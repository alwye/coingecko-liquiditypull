// The LP-burn fix after the second review (12 Dec): a burn in the same transaction as a withdraw or the
// creation, the creator's own deposits, the skip list's own-pool rule, history reads that fail or fall short.
// Transactions here are built (see tx()); the real ones are in fixtures/lp/cases.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lpHistory, lpState } from '../src/lpstate.js';
import { applyLiquidity, classifyLiquidityTx, classifyNewest, lpDownPct } from '../src/chain.js';
import { Creators, creatorWithdrewBefore } from '../src/creators.js';
import { sentence } from '../src/check.js';
import { flagsPayload } from '../src/flags.js';
import { counted, notCountedReason } from '../src/record.js';
import { Tracker, settleDue, settleGiveUp } from '../src/tracker.js';
import { b58decode, b58encode, PUMP_AMM } from '../src/solana.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
// Addresses borrowed from fixtures/lp/cases.json; in these built transactions they only stand for roles.
const CREATOR = '9rce4Cjij9oWqmgKYW151LtuF7CKbZzZKdbZ9zLUoHbi';
const OTHER = 'bqkrRgBhbfHTqedaYbD7WvLVgVrvEjUi2QsBvpH9Tes';
const POOL = 'BKxPARUBGU64T3aVrfxzD3BzMLDxgrSVHucgGDz7YM3T';
const POOL2 = 'ayDHB6RPDqFVKY8Y2qTavruXfMmvjqbDxpj3FCfLgTs';
const LP_MINT = '8JVSKrYJBSAZqXdZReQjRqavUKPyVDKu43nxrPQtoRFv';
const VAULT = 'HpUfSXsRxy2zDyJFYFmYNUbNGyc5KKdHMuGp8adn1WLc';
const ATA = 'ELxX6QmmHQQYJB5S6TFm6zXNs3YNgcZXJsi9qzmbowMi';
const BASE = 'FoDnXTY4rEjpBM9qp8H8i6LAAd5bAPNEb6h4ZfZN2ac3';
const BASE_VAULT = 'unQ6dVW8ikKP3F6g6pLbBjr5GdH8ZtNrvEJpeKGQhMk';
const IX = {
  create: [233, 146, 209, 142, 207, 104, 64, 188],
  deposit: [242, 35, 198, 137, 82, 225, 242, 182],
  withdraw: [183, 18, 70, 156, 148, 109, 161, 34],
};
const T0 = Date.parse('2026-12-11T06:00:00Z');
const MIN = 60_000;
const S = 1_000_000_000_000;
const pool = { creator: CREATOR, lpMint: LP_MINT, solVault: VAULT };
const quiet = { info() {}, warn() {}, error() {} };
const LP = JSON.parse(fs.readFileSync(new URL('./fixtures/lp/cases.json', import.meta.url), 'utf8'));

const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

// A built jsonParsed getTransaction reply. lp: [before, after] of the signer's LP account; sol: [before,
// after] of the SOL vault, or null when the vault is not in it. ixs: 'create', 'deposit', 'withdraw' (its
// data is the discriminator and 3 u64, the first the LP it takes back: lpIn, as on chain) or 'burn' (an
// SPL burn of burnt LP). minted: the LP PumpSwap mints in it (an inner mintTo, as on chain).
function tx({ sig, at, signer = CREATOR, lp, sol = null, ixs, lpIn = null, burnt = null, minted = null }) {
  const keys = [
    { pubkey: signer, signer: true, writable: true },
    { pubkey: ATA, signer: false, writable: true },
    { pubkey: LP_MINT, signer: false, writable: true },
    { pubkey: POOL, signer: false, writable: true },
    { pubkey: PUMP_AMM, signer: false, writable: false },
    { pubkey: TOKEN, signer: false, writable: false },
  ];
  if (sol) keys.push({ pubkey: VAULT, signer: false, writable: true });
  const bal = (i, mint, owner, amount) => ({ accountIndex: i, mint, owner, uiTokenAmount: { amount: String(amount), decimals: 9 } });
  const pre = [bal(1, LP_MINT, signer, lp[0])];
  const post = [bal(1, LP_MINT, signer, lp[1])];
  if (sol) {
    pre.push(bal(6, WSOL, POOL, Math.round(sol[0] * 1e9)));
    post.push(bal(6, WSOL, POOL, Math.round(sol[1] * 1e9)));
  }
  const data = (ix) => Buffer.concat([Buffer.from(IX[ix]), ...(ix === 'withdraw' ? [u64(lpIn ?? lp[0] - lp[1]), u64(0), u64(0)] : [u64(0)])]);
  const instructions = ixs.map((ix) => (ix === 'burn'
    ? { programId: TOKEN, program: 'spl-token', parsed: { type: 'burn', info: { account: ATA, mint: LP_MINT, authority: signer, amount: String(burnt ?? lp[0] - lp[1]) } } }
    : { programId: PUMP_AMM, accounts: [POOL, signer, LP_MINT, ATA, VAULT], data: b58encode(data(ix)) }));
  const inner = minted === null ? [] : [{ index: 0, instructions: [{ programId: TOKEN, program: 'spl-token', parsed: { type: 'mintTo', info: { account: ATA, amount: String(minted), mint: LP_MINT, mintAuthority: POOL } } }] }];
  return {
    blockTime: Math.floor(at / 1000), slot: Math.floor(at / 400),
    transaction: { signatures: [sig], message: { accountKeys: keys, instructions } },
    meta: { err: null, preTokenBalances: pre, postTokenBalances: post, innerInstructions: inner },
  };
}

// One LP mint's history, served the way readWhole and the creator lookup ask for it (newest first).
function rpcFor(txs, { failSigs = false, nullTx = false } = {}) {
  const newestFirst = [...txs].reverse();
  return async (method, params) => {
    if (method === 'getSignaturesForAddress') {
      if (failSigs) throw Object.assign(new Error('rpc getSignaturesForAddress HTTP 429'), { status: 429 });
      const opts = params[1] || {};
      let list = newestFirst.map((t) => ({ signature: t.transaction.signatures[0], slot: t.slot, blockTime: t.blockTime, err: null }));
      if (opts.before) list = list.slice(list.findIndex((x) => x.signature === opts.before) + 1);
      return list.slice(0, opts.limit ?? 1000);
    }
    if (method === 'getTransaction') return nullTx ? null : structuredClone(txs.find((t) => t.transaction.signatures[0] === params[0]) ?? null);
    throw new Error(`unexpected ${method}`);
  };
}

const record = (over = {}) => ({
  pool: POOL, symbol: 'X', baseMint: BASE, flaggedAt: T0 + 60 * MIN, reasons: ['test'], ruleVersion: 1,
  walletMade: true, lpBurned: false, coldStart: false, seenEmpty: false, status: 'trading', pull: null, liq: [], emptiedAt: null,
  chain: { creator: CREATOR, canonical: false, lpMint: LP_MINT, solVault: VAULT, lpSupplyAtFlag: 0, lpSupplyNow: 0, solNow: 50, solAt: T0 + 60 * MIN, peakSol: 50 },
  ...over,
});

const hist = (txs, complete = true) => {
  const { entries, start } = classifyNewest([...txs].reverse(), pool, 0);
  return { entries, h: lpHistory(entries, { complete, start }) };
};

// Tracker.settleBurnt on a record as adopt() leaves it: seen empty (and emptied) when its SOL is low.
async function settle(txs, { poolLp, solNow = 50, rpcOpts = {}, logs = [] }) {
  const empty = solNow < 1;
  const p = record({ status: empty ? 'emptied' : 'trading', seenEmpty: empty, chain: { ...record().chain, solNow, peakSol: solNow, lpUnsettled: { poolLp, tries: 0 } } });
  const fake = { rpc: rpcFor(txs, rpcOpts), now: () => p.flaggedAt + MIN, warn: () => {}, log: { info: (x) => logs.push(x) } };
  const ok = await Tracker.prototype.settleBurnt.call(fake, p);
  return { ok, p, fake };
}

// The creator's pools as getProgramAccounts returns them (the 168-byte slice from offset 43), and LP mint
// supplies of 0.
function creatorRpc(lpSupply, history) {
  const slice = Buffer.concat([b58decode(BASE), b58decode(WSOL), b58decode(LP_MINT), b58decode(BASE_VAULT), b58decode(VAULT), u64(lpSupply)]);
  return async (method, params) => {
    if (method === 'getProgramAccounts') return [{ pubkey: POOL, account: { data: [slice.toString('base64'), 'base64'] } }];
    if (method === 'getMultipleAccounts') return { value: params[0].map(() => ({ data: [u64(0).toString('base64'), 'base64'] })) };
    return history(method, params);
  };
}

const sliverPull = [
  tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 600], ixs: ['create'] }),
  tx({ sig: 'burn1', at: T0 + 20_000, lp: [S, S - 30_000], ixs: ['burn'] }),
  tx({ sig: 'pull1', at: T0 + 40_000, lp: [S - 30_000, 0], sol: [600, 0.00002], ixs: ['withdraw'] }),
];

test('a withdraw\'s LP amount is read from its instruction: on the real BKxP withdraws it is the whole LP delta, no burn beside it', () => {
  const h = LP.history.BKxPARUBGU64T3aVrfxzD3BzMLDxgrSVHucgGDz7YM3T;
  const x = LP.pools.BKxPARUBGU64T3aVrfxzD3BzMLDxgrSVHucgGDz7YM3T;
  const { entries } = classifyNewest([...h.txs].reverse(), { creator: x.creator ?? OTHER, lpMint: x.lpMint, solVault: x.solVault }, 0);
  const withdraws = entries.filter((e) => e.withdraw === true);
  assert.equal(withdraws.length, 2);
  assert.deepEqual(withdraws.map((e) => [e.lpDelta, e.lpBurnt]), [[-776_751_561_968, undefined], [-776_753, undefined]]);
});

test('a burn and a withdraw in one transaction: only the withdrawn part counts as withdrawn (built)', async () => {
  // Half the LP burnt and half withdrawn in one transaction: half the SOL stays in the pool, locked.
  const bw = (at, sol) => tx({ sig: 'bw', at, lp: [S, 0], sol, ixs: ['burn', 'withdraw'], burnt: S / 2, lpIn: S / 2 });
  const txs = [tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 100], ixs: ['create'] }), bw(T0 + MIN, [100, 50])];
  const { entries, h } = hist(txs);
  assert.deepEqual([entries[1].kind, entries[1].withdraw, entries[1].lpDelta, entries[1].lpBurnt], ['remove', true, -S, S / 2]);
  assert.deepEqual([h.withdrawn, h.burnt], [S / 2, S / 2]);
  const s = lpState({ lpSupply: 100 + S / 2, mintSupply: 0, history: h });
  assert.deepEqual([s.state, s.withdrawnShare, s.burnt], ['burned', 0.5, S / 2]);
  // Before the flag: LP burned, never pulled and seen empty with 50 SOL in it.
  const before = await settle(txs, { poolLp: 100 + S / 2, solNow: 50 });
  assert.deepEqual([before.ok, before.p.status, before.p.seenEmpty, before.p.lpBurned, before.p.pull], [true, 'trading', false, true, null]);
  // After the flag: no pull (50 SOL left of 100), and the burnt half is no LP withdrawn.
  const p = record({ chain: { ...record().chain, lpSupplyAtFlag: S, lpSupplyNow: S, peakSol: 100, solNow: 100 } });
  applyLiquidity(p, [classifyLiquidityTx(bw(p.flaggedAt + 5 * MIN, [100, 50]), pool, S)], p.flaggedAt + 6 * MIN, { lpSupply: 0 });
  assert.deepEqual([p.status, p.pull], ['trading', null]);
  assert.equal(lpDownPct(p), 0.5);
});

test('create_pool and a burn of all its LP in one transaction (a lock at launch) is the creation, and settles as LP burned (built)', async () => {
  const lock = tx({ sig: 'cb', at: T0, lp: [0, 0], sol: [0, 10], ixs: ['create', 'burn'], burnt: S, minted: S });
  const e = classifyLiquidityTx(lock, pool, 0);
  assert.deepEqual([e.kind, e.create, e.lpDelta, e.lpBurnt], ['add', true, 0, S]);
  const { h } = hist([lock]);
  assert.deepEqual([h.fromCreation, h.added, h.burnt], [true, S, S]);
  assert.equal(lpState({ lpSupply: 100 + S, mintSupply: 0, history: h }).state, 'burned');
  const { ok, p } = await settle([lock], { poolLp: 100 + S, solNow: 10 });
  assert.deepEqual([ok, p.lpBurned, p.chain.lpUnsettled, notCountedReason(p)], [true, true, undefined, 'lpBurned']);
});

test('the creator\'s own deposit taken back is no withdraw of the LP made at the creation (built)', () => {
  // A lock (all LP burnt), then the creator deposits 19 times that LP and withdraws it again.
  const txs = [
    tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 10], ixs: ['create'] }),
    tx({ sig: 'burnall', at: T0 + MIN, lp: [S, 0], ixs: ['burn'] }),
    tx({ sig: 'dep', at: T0 + 2 * MIN, lp: [0, 19 * S], sol: [10, 200], ixs: ['deposit'] }),
    tx({ sig: 'out', at: T0 + 3 * MIN, lp: [19 * S, 0], sol: [200, 10], ixs: ['withdraw'] }),
  ];
  const whole = lpState({ lpSupply: 100 + S, mintSupply: 0, history: hist(txs).h });
  assert.deepEqual([whole.state, whole.withdrawnShare], ['burned', 0]);
  // From the newest 2 only (the creator lookup's partial read): not withdrawn either.
  assert.equal(lpState({ lpSupply: 100 + S, mintSupply: 0, history: hist(txs.slice(2), false).h }).state, 'unclear');
  // A creator who adds more and then takes everything out still reads withdrawn.
  const pull = [
    tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 10], ixs: ['create'] }),
    tx({ sig: 'burn1', at: T0 + MIN, lp: [S, S - 30_000], ixs: ['burn'] }),
    tx({ sig: 'dep', at: T0 + 2 * MIN, lp: [S - 30_000, 20 * S - 30_000], sol: [10, 200], ixs: ['deposit'] }),
    tx({ sig: 'out', at: T0 + 3 * MIN, lp: [20 * S - 30_000, 0], sol: [200, 0.0001], ixs: ['withdraw'] }),
  ];
  assert.equal(lpState({ lpSupply: 100 + 30_000, mintSupply: 0, history: hist(pull).h }).state, 'withdrawn');
});

test('settleBurnt: withdrawn by the LP, but trading emptied the vault between two withdraws: not LP burned (built)', async () => {
  const txs = [
    tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 100], ixs: ['create'] }),
    tx({ sig: 'burn1', at: T0 + 10_000, lp: [S, S - 30_000], ixs: ['burn'] }),
    tx({ sig: 'w10', at: T0 + MIN, lp: [S - 30_000, 0.9 * S], sol: [100, 90], ixs: ['withdraw'] }),
    // trading takes the vault from 90 to 2 SOL (not an LP-mint transaction)
    tx({ sig: 'wrest', at: T0 + 5 * MIN, lp: [0.9 * S, 0], sol: [2, 0.00001], ixs: ['withdraw'] }),
  ];
  assert.equal(lpState({ lpSupply: 100 + 30_000, mintSupply: 0, history: hist(txs).h }).state, 'withdrawn');
  const { ok, p } = await settle(txs, { poolLp: 100 + 30_000, solNow: 0.00001 });
  assert.deepEqual([ok, p.lpBurned, p.status, p.seenEmpty, p.pull, p.chain.lpUnsettled], [true, false, 'emptied', true, null, undefined]);
  assert.deepEqual(flagsPayload([p], { now: p.flaggedAt + 2 * MIN, statusAll: true }).flags[0].reasons, ['flagged', 'emptied']);
});

test('settleBurnt: a history that does not show the pool as the flag\'s reads did decides nothing (built)', async () => {
  const logs = [];
  // The RPC served the creation only: LP in supply at the flag by the history, none by the LP mint read.
  const short = await settle([tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 40], ixs: ['create'] })], { poolLp: 100 + S, solNow: 40, logs });
  assert.deepEqual([short.ok, short.p.chain.lpUnsettled, short.p.lpBurned, counted(short.p), short.p.chain.lpSupplyNow], [false, { poolLp: 100 + S, tries: 1 }, false, false, 0]);
  // The history adds up to no LP in supply but to another lp_supply than the flag's read: a transaction is missing.
  const off = await settle(sliverPull, { poolLp: 100 + 40_000, solNow: 0.00002 });
  assert.deepEqual([off.ok, off.p.chain.lpUnsettled.tries, off.p.status], [false, 1, 'emptied']);
  // A record kept no lp_supply (the old rule's LP burned): a history short of the last withdraw still has LP
  // in supply at the flag, which the LP mint read did not show.
  const crumb = await settle([...sliverPull.slice(0, 2), tx({ sig: 'main', at: T0 + 40_000, lp: [S - 30_000, 1000], sol: [600, 0.0006], ixs: ['withdraw'] })], { poolLp: null, solNow: 0.0006 });
  assert.deepEqual([crumb.ok, crumb.p.chain.lpUnsettled.tries, crumb.p.status], [false, 1, 'emptied']);
  // The same history with the flag's lp_supply settles it.
  const fits = await settle(sliverPull, { poolLp: 100 + 30_000, solNow: 0.00002 });
  assert.deepEqual([fits.ok, fits.p.status, fits.p.pull.sig], [true, 'pulled', 'pull1']);
  // After 12 tries, one line says it is read once an hour from then on.
  const p = short.p;
  p.chain.lpUnsettled.tries = 11;
  await Tracker.prototype.settleBurnt.call(short.fake, p);
  assert.deepEqual([p.chain.lpUnsettled.tries, p.chain.lpUnsettled.triedAt], [12, p.flaggedAt + MIN]);
  assert.equal(logs.filter((x) => /not read after 12 tries/.test(x)).length, 1);
});

test('settleBurnt backs off after its 12 tries: 1 h, 6 h, then once a day, and never after it gives up', () => {
  const HOUR = 60 * MIN;
  const due = (u, after) => settleDue(u, T0 + after);
  assert.deepEqual([due({ tries: 0 }, 0), due({ tries: 11, triedAt: T0 }, 0), due(undefined, 0), due(null, 0)], [true, true, false, false]);
  const waits = [59 * MIN, HOUR, 6 * HOUR - 1, 6 * HOUR, 24 * HOUR - 1, 24 * HOUR];
  const at = (tries) => waits.map((w) => due({ tries, triedAt: T0 }, w));
  assert.deepEqual(at(12), [false, true, true, true, true, true]);
  assert.deepEqual(at(13), [false, false, false, true, true, true]);
  assert.deepEqual(at(14), [false, false, false, false, false, true]);
  assert.deepEqual(at(40), [false, false, false, false, false, true]);
  assert.equal(due({ tries: 40, triedAt: T0, gaveUpAt: T0 }, 365 * 24 * HOUR), false);
});

test('settleBurnt gives up after two reads in a row with no history from the creation, a day after the pool was made (built)', async () => {
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  // served: the LP mint's transactions the RPC still has. [] is an empty signature list (past its window);
  // sliverPull without its creation is a history that does not reach it.
  let served = [];
  let fail = false;
  let t;
  const logs = [];
  const fake = { rpc: (m, params, o) => rpcFor(served, { failSigs: fail })(m, params, o), now: () => t, warn: () => {}, log: { info: (x) => logs.push(x) } };
  const pool = (createdAt) => record({ createdAt, status: 'emptied', seenEmpty: true, chain: { ...record().chain, solNow: 0.00002, lpUnsettled: { poolLp: 100 + 30_000, tries: 0 } } });
  const tries = async (p, n) => {
    for (let i = 0; i < n; i++) assert.equal(await Tracker.prototype.settleBurnt.call(fake, p), false);
    return p.chain.lpUnsettled;
  };
  // A pool made 2 days ago (the old rule's record sent back to unsettled on start): empty lists. It still
  // gets its 12 tries, then one line, and no more reads.
  const old = pool(T0 - 2 * DAY);
  t = old.flaggedAt + MIN;
  let u = await tries(old, 11);
  assert.deepEqual([u.tries, u.noCreation, u.gaveUpAt, logs], [11, 11, undefined, []]);
  u = await tries(old, 1);
  assert.deepEqual([u.tries, u.gaveUpAt], [12, t]);
  assert.deepEqual(logs, [`LP history not read: X ${POOL} after 12 tries, the RPC showed no history from its creation 12 times in a row; not read again, left out of the counts`]);
  assert.equal(settleDue(u, t + 365 * DAY), false);
  assert.deepEqual([old.status, old.lpBurned, old.pull, counted(old), notCountedReason({ ...old, seenEmpty: false })], ['emptied', false, null, false, 'lpUnread']);
  // A pool made 30 min before its flag, read 1 min after it: a history short of the creation is no sign of
  // the RPC's window. Its 12 tries end in the usual line; a day after it was made, the next one gives up.
  logs.length = 0;
  served = sliverPull.slice(1);
  const young = pool(T0 + 30 * MIN);
  u = await tries(young, 12);
  assert.deepEqual([u.tries, u.noCreation, u.gaveUpAt], [12, 12, undefined]);
  assert.deepEqual(logs, [`LP history not read after 12 tries: X ${POOL}; read again after 1 h, 6 h, then once a day`]);
  t = T0 + 30 * MIN + DAY;
  u = await tries(young, 1);
  assert.deepEqual([u.tries, u.gaveUpAt], [13, t]);
  // Two in a row: a failed call leaves the count as it is, and a read that reaches the creation starts it again.
  const mixed = pool(T0 - 2 * DAY);
  mixed.chain.lpUnsettled.tries = 20;
  served = [];
  u = await tries(mixed, 0);
  await tries(mixed, 1);
  assert.deepEqual([u.noCreation, u.gaveUpAt], [1, undefined]);
  fail = true;
  await tries(mixed, 1);
  assert.deepEqual([u.noCreation, u.gaveUpAt], [1, undefined]);
  fail = false;
  served = sliverPull;
  mixed.chain.lpUnsettled.poolLp = 100 + 40_000; // read in full from the creation, but not as the flag's reads showed it
  await tries(mixed, 1);
  assert.deepEqual([u.noCreation, u.gaveUpAt], [undefined, undefined]);
  served = [];
  await tries(mixed, 1);
  assert.deepEqual([u.noCreation, u.gaveUpAt], [1, undefined]);
  await tries(mixed, 1);
  assert.deepEqual([u.noCreation, u.gaveUpAt, u.tries], [2, t, 25]);
});

test('settleGiveUp: not followed for 3 days, only once the 1 h, 6 h and a day waits are done; never while followed', () => {
  const DAY = 24 * 60 * MIN;
  const p = (status, over = {}) => record({ status, flaggedAt: T0, stoppedAt: status === 'stopped' ? T0 + 2 * DAY : null, ...over });
  const u = (tries) => ({ poolLp: 100 + 30_000, tries });
  assert.equal(settleGiveUp(p('stopped'), u(15), T0 + 5 * DAY), 'not followed for 3 days');
  assert.equal(settleGiveUp(p('stopped'), u(15), T0 + 5 * DAY - 1), null);
  assert.equal(settleGiveUp(p('stopped'), u(14), T0 + 30 * DAY), null);
  assert.equal(settleGiveUp(p('trading'), u(60), T0 + 30 * DAY), null);
  // Emptied: from emptiedAt, or from the flag when it was empty at its flag.
  assert.equal(settleGiveUp(p('emptied', { emptiedAt: T0 + DAY }), u(15), T0 + 4 * DAY), 'not followed for 3 days');
  assert.equal(settleGiveUp(p('emptied', { emptiedAt: T0 + DAY }), u(15), T0 + 4 * DAY - 1), null);
  assert.equal(settleGiveUp(p('emptied'), u(15), T0 + 3 * DAY), 'not followed for 3 days');
  // Two reads with no creation, before the 12 tries are done: not yet.
  assert.equal(settleGiveUp(p('stopped', { createdAt: T0 - 5 * DAY }), { ...u(11), noCreation: 11 }, T0), null);
  assert.equal(settleGiveUp(p('stopped', { createdAt: T0 - 5 * DAY }), { ...u(12), noCreation: 2 }, T0), 'the RPC showed no history from its creation 2 times in a row');
  assert.equal(settleGiveUp(p('stopped', { createdAt: T0 - 5 * DAY }), { ...u(12), noCreation: 1 }, T0), null);
});

test('skip list: no creator_withdrew_before for a creator whose only withdrawn pool is this one, while its LP history is not read', async () => {
  // At adopt the history read got a 429: the pool waits unsettled, already empty.
  const { ok, p } = await settle(sliverPull, { poolLp: 100 + 30_000, solNow: 0.00002, rpcOpts: { failSigs: true } });
  assert.deepEqual([ok, p.status, p.seenEmpty, !!p.chain.lpUnsettled], [false, 'emptied', true, true]);
  // The creator lookup queued next reads the same history and counts the pool withdrawn.
  const c = new Creators({ rpc: creatorRpc(100 + 30_000, rpcFor(sliverPull)), now: () => p.flaggedAt + MIN, sleep: async () => {}, log: quiet });
  const entry = await c.history(CREATOR, { lane: 'bg' });
  assert.deepEqual([entry.made, entry.withdrawn], [1, 1]);
  const raw = c.entries().get(CREATOR);
  assert.deepEqual(raw.withdrawnPools, [POOL]);
  const reasons = (pools, creators) => flagsPayload(pools, { creators, now: p.flaggedAt + 2 * MIN, statusAll: true }).flags.map((f) => f.reasons);
  assert.deepEqual(reasons([p], { [CREATOR]: raw }), [['flagged', 'emptied']]);
  // Another flagged pool of the same creator does get the reason.
  assert.deepEqual(reasons([{ ...p, pool: POOL2, chain: { ...p.chain, lpUnsettled: undefined }, seenEmpty: false, status: 'trading' }], { [CREATOR]: raw }), [['flagged', 'creator_withdrew_before']]);
  // An entry saved before withdrawnPools: a read after the flag of a pool with no LP at its flag counts it.
  const old = { made: 1, withdrawn: 1, open: 0, readAt: p.flaggedAt + MIN };
  assert.deepEqual(reasons([p], { [CREATOR]: old }), [['flagged', 'emptied']]);
  assert.deepEqual(reasons([{ ...p, status: 'pulled', pull: { at: null, seenAt: null }, chain: { ...p.chain, lpUnsettled: undefined } }], { [CREATOR]: old }), [['flagged', 'pulled']]);
  assert.equal(creatorWithdrewBefore({ withdrawn: 2, withdrawnPools: [POOL, POOL2] }, { pool: POOL }), true);
  // A read that counted this pool withdrawn before the record saw its pull: still not a reason for this pool.
  const trading = { ...p, status: 'trading', seenEmpty: false, chain: { ...p.chain, lpUnsettled: undefined } };
  assert.deepEqual(reasons([trading], { [CREATOR]: raw }), [['flagged']]);
  assert.deepEqual(reasons([trading], { [CREATOR]: { ...raw, withdrawnPools: [POOL2] } }), [['flagged', 'creator_withdrew_before']]);
});

test('the check: a burn is named only when a transaction read shows one; a failed or empty read says so (built)', () => {
  const lp = (txs, complete) => lpState({ lpSupply: 100 + S, mintSupply: 0, history: hist(txs, complete).h });
  // lp_supply read before a plain withdraw, the LP mint after it: lp_supply alone shows LP burnt that was not.
  const race = lp([tx({ sig: 'w', at: T0 + 10 * MIN, lp: [S, 0], sol: [100, 0.00001], ixs: ['withdraw'] })], false);
  assert.equal(race.state, 'unclear');
  assert.equal(sentence('no_lp', { lp: race, lpTx: 'read' }), 'No pool shares are left. The pool share transactions read do not show whether the money was withdrawn or the pool shares burned.');
  const burnSeen = lp([tx({ sig: 'b', at: T0 + 10 * MIN, lp: [S, S - 30_000], ixs: ['burn'] })], false);
  assert.equal(sentence('no_lp', { lp: burnSeen, lpTx: 'burn' }), 'No pool shares are left, and some were burned. The pool share transactions read do not show whether the rest was withdrawn or burned.');
  const alone = lpState({ lpSupply: 100 + S, mintSupply: 0 });
  assert.equal(sentence('no_lp', { lp: alone, lpTx: 'failed' }), 'No pool shares are left. Its pool share transactions could not be read just now, so a withdrawal cannot be told from a burn of the pool shares.');
  assert.equal(sentence('no_lp', { lp: alone, lpTx: 'none' }), 'No pool shares are left. Solana returned none of its pool share transactions, so a withdrawal cannot be told from a burn of the pool shares.');
});

test('the check: "trading took its SOL out" only when no withdraw took SOL since the flag (built)', () => {
  const s = (liq) => ({ supply: 0, sol: 0.1, record: { flaggedAt: T0, liq, chain: { peakSol: 40 } }, lp: { state: 'burned', burnt: 5, withdrawnShare: 0.6, whole: true } });
  const w = { kind: 'remove', withdraw: true, at: T0 + MIN, lpDelta: -6, solOut: 30 };
  assert.equal(sentence('emptied', s([])), 'Its pool shares are burned and only 0.10 SOL is left in the pool: trading took its SOL out. 60% of the pool shares were withdrawn and the rest burned.');
  assert.equal(sentence('emptied', s([w])), 'Its pool shares are burned and only 0.10 SOL is left in the pool. 60% of the pool shares were withdrawn and the rest burned.');
  // A withdraw before the flag does not count.
  assert.match(sentence('emptied', s([{ ...w, at: T0 - MIN }])), /trading took its SOL out/);
});

test('creator lookups: a pool whose history read fails waits behind the others, a full unclear read is not asked again for 6 h', async () => {
  const addr = (i) => b58encode(Buffer.alloc(32, i + 1));
  const pools = Array.from({ length: 6 }, (_, i) => ({ pool: addr(10 + i), lpMint: addr(20 + i) }));
  const slice = (p) => Buffer.concat([b58decode(BASE), b58decode(WSOL), b58decode(p.lpMint), b58decode(BASE_VAULT), b58decode(VAULT), u64(5000)]);
  const asked = [];
  let served = false;
  const rpc = async (method, params) => {
    if (method === 'getProgramAccounts') return pools.map((p) => ({ pubkey: p.pool, account: { data: [slice(p).toString('base64'), 'base64'] } }));
    if (method === 'getMultipleAccounts') return { value: params[0].map(() => ({ data: [u64(0).toString('base64'), 'base64'] })) };
    if (method === 'getSignaturesForAddress') {
      asked.push(pools.findIndex((p) => p.lpMint === params[0]));
      return [{ signature: `s${params[0].slice(0, 6)}`, err: null }];
    }
    // Not served yet (a failed read), then served: a deposit by another wallet, which shows nothing.
    if (method === 'getTransaction') return served ? tx({ sig: params[0], at: T0, signer: OTHER, lp: [0, 1], sol: [1, 2], ixs: ['deposit'] }) : null;
    throw new Error(method);
  };
  let t = T0;
  const c = new Creators({ rpc, now: () => t, sleep: async () => {}, log: quiet, ttlMs: 1 });
  for (let i = 0; i < 2; i++) {
    t += 10_000;
    await c.history(CREATOR, { lane: 'bg' });
  }
  assert.deepEqual(asked, [0, 1, 2, 3, 4, 5]);
  // The failed reads mark the entry: not fresh for the background, read again on start and by the sweep.
  assert.equal(c.entries().get(CREATOR).settleFailed, true);
  assert.deepEqual([c.oldRule(CREATOR), c.fresh(CREATOR, { bg: true }), c.settleFailed()], [true, null, [CREATOR]]);
  // Served now: every pool read in full stays unclear, and is not read again for 6 h.
  served = true;
  for (let i = 0; i < 2; i++) {
    t += 10_000;
    await c.history(CREATOR, { lane: 'bg' });
  }
  assert.equal(asked.length, 12);
  assert.equal(c.entries().get(CREATOR).settleFailed, undefined);
  assert.equal(c.oldRule(CREATOR), false);
  t += 10_000;
  await c.history(CREATOR, { lane: 'bg' });
  assert.equal(asked.length, 12);
  t += 6 * 3_600_000;
  await c.history(CREATOR, { lane: 'bg' });
  assert.equal(asked.length, 15);
});

test('creator lookups: a 429 on the LP history is read again after 30 min by the sweep, and on start (built)', async () => {
  let t = T0;
  let down = true;
  const history = async (method, params) => (down && method === 'getSignaturesForAddress' ? Promise.reject(Object.assign(new Error('HTTP 429'), { status: 429 })) : rpcFor(sliverPull)(method, params));
  const c = new Creators({ rpc: creatorRpc(100 + 30_000, history), now: () => t, sleep: async () => {}, log: quiet });
  const first = await c.history(CREATOR, { lane: 'bg' });
  assert.deepEqual([first.withdrawn, first.unclear, c.entries().get(CREATOR).settleFailed, c.oldRule(CREATOR)], [0, 1, true, true]);
  // The tracker's creator sweep: not before 30 min, then once.
  const asked = [];
  const fake = { creators: { readAgain: () => c.readAgain(), get: (w) => c.get(w), enqueue: (w) => asked.push(w) > 0 }, store: { all: () => [] }, now: () => t, creatorAsked: new Map() };
  t += 10 * MIN;
  Tracker.prototype.creatorSweep.call(fake);
  assert.deepEqual(asked, []);
  t += 21 * MIN;
  Tracker.prototype.creatorSweep.call(fake);
  Tracker.prototype.creatorSweep.call(fake);
  assert.deepEqual(asked, [CREATOR]);
  down = false;
  const again = await c.history(CREATOR, { lane: 'bg' });
  assert.deepEqual([again.withdrawn, again.unclear, c.entries().get(CREATOR).settleFailed, c.oldRule(CREATOR)], [1, 0, undefined, false]);
});

test('creator lookups: a check read does not clear a failed LP history read; one that settles the pool does (built)', async () => {
  let t = T0;
  let known = null;
  const history = async (method, params) => (method === 'getSignaturesForAddress' ? Promise.reject(Object.assign(new Error('HTTP 429'), { status: 429 })) : rpcFor(sliverPull)(method, params));
  const base = creatorRpc(100 + 30_000, history);
  const calls = [];
  const rpc = (method, params, opts) => {
    calls.push([method, opts?.lane]);
    return base(method, params, opts);
  };
  const c = new Creators({ rpc, now: () => t, sleep: async () => {}, log: quiet, known: () => known });
  await c.history(CREATOR, { lane: 'bg' });
  assert.equal(c.entries().get(CREATOR).settleFailed, true);
  // 15 min on, a check reads the wallet: no LP history on the check lane, so the pool is still unclear.
  t += 15 * MIN;
  const check = await c.history(CREATOR, { lane: 'check' });
  assert.deepEqual([check.withdrawn, check.unclear], [0, 1]);
  assert.deepEqual(calls.filter(([, lane]) => lane === 'check').map(([m]) => m), ['getProgramAccounts', 'getMultipleAccounts']);
  const e = c.entries().get(CREATOR);
  assert.deepEqual([e.lane, e.settleFailed, c.oldRule(CREATOR), c.settleFailed(), c.fresh(CREATOR, { bg: true })], ['check', true, true, [CREATOR], null]);
  // The sweep still reads it again, 30 min after that check read.
  const asked = [];
  const fake = { creators: { readAgain: () => c.readAgain(), get: (w) => c.get(w), enqueue: (w) => asked.push(w) > 0 }, store: { all: () => [] }, now: () => t, creatorAsked: new Map() };
  t += 29 * MIN;
  Tracker.prototype.creatorSweep.call(fake);
  assert.deepEqual(asked, []);
  t += 2 * MIN;
  Tracker.prototype.creatorSweep.call(fake);
  assert.deepEqual(asked, [CREATOR]);
  // A check read that settles the pool itself (the record has its pull now) leaves nothing to read again.
  known = 'withdrawn';
  const settled = await c.history(CREATOR, { lane: 'check' });
  assert.deepEqual([settled.withdrawn, settled.unclear, c.entries().get(CREATOR).settleFailed, c.oldRule(CREATOR), c.settleFailed()], [1, 0, undefined, false, []]);
});

// Round 3 (the dry start on the live data): creators saved by the old rule, read again on start.
function oldRuleFile(readAt) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-lpburn-'));
  const file = path.join(dir, 'creators.json');
  // Saved by the rule before lpstate.js: the sliver pull counted open.
  fs.writeFileSync(file, JSON.stringify({ [CREATOR]: { made: 1, withdrawn: 0, open: 1, readAt } }));
  return { dir, file };
}
const startStore = { all: () => [{ pool: POOL, walletMade: true, flaggedAt: T0, chain: { creator: CREATOR } }] };

test('on start, a creator the old rule read a few minutes before is read again at once, not taken as fresh (built)', async () => {
  let t = T0 + 10 * MIN;
  const { dir, file } = oldRuleFile(t - 3 * MIN);
  try {
    const calls = [];
    const base = creatorRpc(100 + 30_000, rpcFor(sliverPull));
    const rpc = (method, params, opts) => {
      calls.push(method);
      return base(method, params, opts);
    };
    const c = new Creators({ rpc, file, now: () => t, sleep: async () => {}, log: quiet });
    // Under the 10 min a read stays fresh, but read by the old rule: fresh on neither lane.
    assert.deepEqual([c.oldRule(CREATOR), c.fresh(CREATOR), c.fresh(CREATOR, { bg: true })], [true, null, null]);
    assert.equal(Tracker.prototype.enqueueUnreadCreators.call({ creators: c, store: startStore, log: quiet }), 1);
    await c.drainDone;
    const e = c.entries().get(CREATOR);
    assert.deepEqual([e.lpRule, e.made, e.withdrawn, e.open, c.oldRule(CREATOR), calls[0]], [3, 1, 1, 0, false, 'getProgramAccounts']);
    // A read by this rule 3 min old is fresh: not queued again.
    t += 3 * MIN;
    assert.equal(Tracker.prototype.enqueueUnreadCreators.call({ creators: c, store: startStore, log: quiet }), 0);
    assert.equal(c.enqueue(CREATOR), false);
    assert.ok(c.fresh(CREATOR, { bg: true }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an old-rule creator whose read on start fails is read again by the sweep, 30 min after its read, until one works (built)', async () => {
  let t = T0 + 10 * MIN;
  const { dir, file } = oldRuleFile(t - 3 * MIN);
  try {
    let down = true;
    const base = creatorRpc(100 + 30_000, rpcFor(sliverPull));
    const rpc = async (method, params, opts) => {
      if (down && method === 'getProgramAccounts') throw Object.assign(new Error('rpc getProgramAccounts HTTP 403'), { status: 403 });
      return base(method, params, opts);
    };
    const c = new Creators({ rpc, file, now: () => t, sleep: async () => {}, log: quiet });
    assert.equal(Tracker.prototype.enqueueUnreadCreators.call({ creators: c, store: startStore, log: quiet }), 1);
    await c.drainDone;
    // Nothing saved: the old-rule entry stays, to read again.
    assert.deepEqual([c.entries().get(CREATOR).lpRule, c.entries().get(CREATOR).open, c.readAgain(), c.settleFailed()], [undefined, 1, [CREATOR], []]);
    const asked = [];
    const creators = { readAgain: () => c.readAgain(), get: (w) => c.get(w), enqueue: (w) => (asked.push(t - T0) && c.enqueue(w)) };
    const fake = { creators, store: { all: () => [] }, now: () => t, creatorAsked: new Map() };
    const sweep = async () => {
      Tracker.prototype.creatorSweep.call(fake);
      await c.drainDone;
    };
    t += 20 * MIN; // 23 min after the read
    await sweep();
    assert.deepEqual(asked, []);
    t += 8 * MIN; // 31 min: asked, and it fails again
    await sweep();
    t += 5 * MIN; // asked 5 min ago
    await sweep();
    assert.deepEqual(asked, [38 * MIN]);
    assert.equal(c.oldRule(CREATOR), true);
    down = false;
    t += 6 * MIN;
    await sweep();
    assert.deepEqual(asked, [38 * MIN, 49 * MIN]);
    const e = c.entries().get(CREATOR);
    assert.deepEqual([e.lpRule, e.withdrawn, e.open, c.readAgain()], [3, 1, 0, []]);
    t += 40 * MIN;
    await sweep();
    assert.equal(asked.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settleBurnt: a reply it cannot read, or with no block time, is a read cut short, not a history without the creation (built)', async () => {
  const sliver = rpcFor(sliverPull);
  const create = sliverPull[0].transaction.signatures[0];
  const answers = {
    noMeta: async (method, params) => (method === 'getTransaction' && params[0] === create ? { transaction: { signatures: [create], message: { accountKeys: [] } }, meta: null } : sliver(method, params)),
    noBlockTime: async (method, params) => {
      const out = await sliver(method, params);
      if (method === 'getTransaction' && params[0] === create) out.blockTime = null;
      return out;
    },
    // The control: every signature read and no creation among them.
    noCreation: rpcFor(sliverPull.slice(1)),
  };
  const out = {};
  for (const [k, rpc] of Object.entries(answers)) {
    const p = record({ chain: { ...record().chain, lpUnsettled: { poolLp: 100 + 30_000, tries: 0, noCreation: 1 } } });
    const fake = { rpc, now: () => p.flaggedAt + MIN, warn: () => {}, log: { info() {} } };
    const ok = await Tracker.prototype.settleBurnt.call(fake, p);
    out[k] = [ok, p.chain.lpUnsettled.tries, p.chain.lpUnsettled.noCreation];
  }
  assert.deepEqual(out, { noMeta: [false, 1, 1], noBlockTime: [false, 1, 1], noCreation: [false, 1, 2] });
});

test('a lock whose creator deposits 20 times its LP: taken out by another wallet it reads withdrawn, by the creator burned (docs/METHOD.md, More limits)', () => {
  // Kept on purpose: without LP per holder, no rule nets both. Withdrawn is the SOL vault's answer (95% of
  // its SOL left in a withdraw); the creator's own round trip is netted (round 2).
  const moves = (creatorWithdraws) => lpHistory([
    { kind: 'add', lpDelta: S, byCreator: true, create: true, at: T0 },
    { kind: 'remove', lpDelta: -S, byCreator: true, withdraw: false, at: T0 + 10_000 },
    { kind: 'add', lpDelta: 20 * S, byCreator: true, create: false, at: T0 + 20_000 },
    { kind: 'remove', lpDelta: -20 * S, byCreator: creatorWithdraws, withdraw: true, at: T0 + 40_000 },
  ], { complete: true, start: 0 });
  const read = (h) => {
    const s = lpState({ lpSupply: 100 + S, mintSupply: 0, history: h });
    return [s.state, Math.round(s.withdrawnShare * 1000) / 1000, s.whole];
  };
  assert.deepEqual(read(moves(false)), ['withdrawn', 0.952, true]);
  assert.deepEqual(read(moves(true)), ['burned', 0, true]);
});
