import test from 'node:test';
import assert from 'node:assert/strict';
import { feeRates, toll, volumeSince, volumeStep, ownership, parseEvents, drainEvent } from '../src/lp.js';
import { decodeFeeConfig, decodePool, isOnCurve, b58decode, b58encode, findProgramAddress, PUMP_AMM, PUMP_FEES } from '../src/solana.js';

// Fee config as read from Solana on 2026-12-06 (first and last tiers).
const FEES = {
  flat: { lpBps: 25, protocolBps: 5, creatorBps: 0 },
  tiers: [
    { marketCapLamports: 0, fees: { lpBps: 2, protocolBps: 93, creatorBps: 30 } },
    { marketCapLamports: 420e9, fees: { lpBps: 20, protocolBps: 5, creatorBps: 95 } },
    { marketCapLamports: 98240e9, fees: { lpBps: 20, protocolBps: 5, creatorBps: 5 } },
  ],
};

test('wallet-made pools pay the flat fee; pump pools pay by market cap', () => {
  assert.deepEqual(feeRates({ canonical: false }, FEES, 1e6, 60), { lpBps: 25, protocolBps: 5, creatorBps: 0, tier: 'flat' });
  // $20k / $60 = 333 SOL: below 420 SOL
  assert.equal(feeRates({ canonical: true }, FEES, 20000, 60).lpBps, 2);
  // $600k / $60 = 10,000 SOL
  assert.equal(feeRates({ canonical: true }, FEES, 600000, 60).creatorBps, 95);
  assert.equal(feeRates({ canonical: true }, FEES, 1e10, 60).creatorBps, 5);
  assert.equal(feeRates(null, FEES, 1, 1), null);
});

test('toll splits volume by fee rate', () => {
  const t = toll(1_000_000, FEES.flat);
  assert.equal(t.lpUsd, 2500);
  assert.equal(t.protocolUsd, 500);
  assert.equal(t.creatorUsd, 0);
});

test('volume since the last check uses the smallest window that covers it', () => {
  const vol = { m5: 500, m15: 1200, m30: 2000, h1: 3600, h6: 9000, h24: 20000 };
  assert.equal(volumeSince(vol, 5 * 60_000), 500);
  assert.equal(volumeSince(vol, 10 * 60_000), 800);
  assert.equal(volumeSince(vol, 45 * 60_000), 2700);
  assert.equal(volumeSince(vol, 3 * 86_400_000), 20000);
  assert.equal(volumeSince({ m5: null, m15: 300 }, 5 * 60_000), 100);
});

const ev = (kind, at, wallet, usd, tx = `${kind}${at}`) => ({ attributes: { kind, block_timestamp: at, tx_from_address: wallet, volume_in_usd: String(usd), tx_hash: tx } });

test('ownership: the creator supplied it unless other wallets added', () => {
  const events = parseEvents([
    ev('remove', '2026-12-05T15:57:30Z', 'CREATOR', 46853),
    ev('add', '2026-12-05T14:00:00Z', 'CREATOR', 2000),
    ev('add', '2026-12-05T14:30:00Z', 'OTHER', 12),
  ]);
  assert.equal(events[0].kind, 'add'); // sorted by time
  const o = ownership(events, 'CREATOR');
  assert.equal(o.creatorAddsUsd, 2000);
  assert.equal(o.outsideWallets, 1);
  assert.equal(o.outsideUsd, 12);
  assert.equal(o.removes, 1);
  assert.equal(o.biggestRemove.usd, 46853);
});

test('drain: one wallet\'s removes added up, at least half the liquidity', () => {
  const events = parseEvents([ev('remove', '2026-12-05T15:57:30Z', 'A', 46853), ev('remove', '2026-12-05T15:00:00Z', 'A', 300)]);
  const d = drainEvent(events, 90000);
  assert.equal(d.usd, 47153);
  assert.equal(d.count, 2);
  assert.equal(d.tx, 'remove2026-12-05T15:57:30Z'); // the biggest
  assert.equal(d.at, Date.parse('2026-12-05T15:57:30Z')); // the last
  assert.equal(drainEvent(events, 200000), null);
  assert.equal(drainEvent([], 1000), null);
});

test('drain: removes before the last read that showed SOL do not count', () => {
  // An $87k pull at hour 1, the pool refills, then the final pull in two parts after the flag.
  const events = parseEvents([
    ev('remove', '2026-12-05T11:00:00Z', 'CREATOR', 87100),
    ev('remove', '2026-12-05T16:00:00Z', 'CREATOR', 75000),
    ev('remove', '2026-12-05T16:01:00Z', 'CREATOR', 65000),
    ev('remove', '2026-12-05T16:02:00Z', 'OTHER', 500),
  ]);
  const since = Date.parse('2026-12-05T15:00:00Z');
  const d = drainEvent(events, 141000, since);
  assert.equal(d.usd, 140000);
  assert.equal(d.wallet, 'CREATOR');
  assert.equal(d.at, Date.parse('2026-12-05T16:01:00Z'));
  // Split between two wallets, neither reaches half: no drain event.
  const split = parseEvents([ev('remove', '2026-12-05T16:00:00Z', 'A', 40000), ev('remove', '2026-12-05T16:01:00Z', 'B', 40000)]);
  assert.equal(drainEvent(split, 100000, since), null);
});

test('volume under a day old follows the API 24-hour figure', () => {
  const now = Date.parse('2026-12-05T16:00:00Z');
  const v0 = { lifeUsd: 1_000_000, exact: true, h24: 1_000_000, at: now - 300_000 };
  const r = (h24, m5) => ({ vol: { m5, m15: m5 * 3, h24 } });
  let x = volumeStep(v0, r(1_200_000, 150_000), 10 * 3_600_000, now);
  assert.equal(x.step, 200_000);
  assert.equal(x.volume.lifeUsd, 1_200_000);
  assert.equal(x.volume.exact, true);
  // Past a day old, windows estimate it and the total is no longer exact.
  x = volumeStep(x.volume, r(1_250_000, 40_000), 25 * 3_600_000, now + 300_000);
  assert.equal(x.step, 40_000);
  assert.equal(x.volume.lifeUsd, 1_240_000);
  assert.equal(x.volume.exact, false);
});

test('base58, curve check and PDA derivation', () => {
  const s = 'So11111111111111111111111111111111111111112';
  assert.equal(b58encode(b58decode(s)), s);
  assert.equal(b58encode(b58decode('11111111111111111111111111111111')), '11111111111111111111111111111111');
  assert.equal(isOnCurve(b58decode('8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP')), true);
  // The fee config PDA, checked against the account that exists on mainnet.
  const pda = findProgramAddress([Buffer.from('fee_config'), b58decode(PUMP_AMM)], PUMP_FEES);
  assert.equal(pda.address, '5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx');
  assert.equal(isOnCurve(b58decode(pda.address)), false);
});

test('decode the fee config and pool accounts', () => {
  const fc = Buffer.alloc(8 + 1 + 32 + 24 + 4 + 40 + 4 + 24);
  Buffer.from([143, 52, 146, 187, 219, 123, 76, 155]).copy(fc, 0);
  let o = 41;
  for (const v of [25n, 5n, 0n]) { fc.writeBigUInt64LE(v, o); o += 8; }
  fc.writeUInt32LE(1, o); o += 4;
  fc.writeBigUInt64LE(420000000000n, o); o += 16;
  for (const v of [20n, 5n, 95n]) { fc.writeBigUInt64LE(v, o); o += 8; }
  const d = decodeFeeConfig(fc);
  assert.deepEqual(d.flat, { lpBps: 25, protocolBps: 5, creatorBps: 0 });
  assert.deepEqual(d.tiers, [{ marketCapLamports: 420e9, fees: { lpBps: 20, protocolBps: 5, creatorBps: 95 } }]);
  assert.throws(() => decodeFeeConfig(Buffer.alloc(80)));

  const pool = Buffer.alloc(211);
  Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]).copy(pool, 0);
  b58decode('8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP').copy(pool, 11); // a wallet
  b58decode('So11111111111111111111111111111111111111112').copy(pool, 75);
  pool.writeBigUInt64LE(100n, 203);
  const p = decodePool(pool);
  assert.equal(p.creator, '8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP');
  assert.equal(p.canonical, false);
  assert.equal(p.lpSupply, 100);
  assert.equal(p.coinCreator, null);
});
