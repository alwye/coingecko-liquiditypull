import test from 'node:test';
import assert from 'node:assert/strict';
import { poolRow, turnover, walletPattern, washReasons, looksDrained, isSolPair } from '../src/signals.js';

const NOW = Date.parse('2026-12-06T05:00:00Z');
const SOL = 'So11111111111111111111111111111111111111112';

// Shaped like a pools/multi row with include_composition (numbers from a real wash pool, rounded).
const raw = (over = {}) => ({
  attributes: {
    address: 'BYybjxtreQLagUBXeMkdrDan77A8R2d3cPZjKW7sEyAz',
    name: 'MOGMAS / SOL',
    pool_created_at: '2026-12-06T02:30:00Z',
    reserve_in_usd: '155142',
    fdv_usd: '900000',
    base_token_price_usd: '0.0009',
    base_token_price_quote_token: '0.0000158',
    quote_token_price_usd: '57',
    volume_usd: { m5: '20000', m15: '61000', m30: '120000', h1: '217000', h6: '1300000', h24: '16040000' },
    transactions: {
      h1: { buys: 6000, sells: 5500, buyers: 900, sellers: 6 },
      h24: { buys: 16017, sells: 14032, buyers: 1996, sellers: 14, unique_traders: 2004 },
    },
    base_token_liquidity_usd: '77000',
    quote_token_liquidity_usd: '78000',
    base_token_balance: '85000000',
    quote_token_balance: '1368',
    ...over,
  },
  relationships: {
    base_token: { data: { id: 'solana_7uUsbzHvSDDURGr12UexX6KHxYYnUMVJHkUNFQZJiawx' } },
    quote_token: { data: { id: `solana_${SOL}` } },
    dex: { data: { id: 'pumpswap' } },
  },
});

test('poolRow reads the fields the tracker needs', () => {
  const r = poolRow(raw());
  assert.equal(r.pool, 'BYybjxtreQLagUBXeMkdrDan77A8R2d3cPZjKW7sEyAz');
  assert.equal(r.baseMint, '7uUsbzHvSDDURGr12UexX6KHxYYnUMVJHkUNFQZJiawx');
  assert.equal(r.symbol, 'MOGMAS');
  assert.equal(r.dex, 'pumpswap');
  assert.equal(r.vol.h24, 16040000);
  assert.equal(r.tx.h24.traders, 2004);
  assert.equal(r.composition.quoteLiqUsd, 78000);
  assert.ok(isSolPair(r));
});

test('turnover scales a young pool by its age', () => {
  const r = poolRow(raw());
  const t = turnover(r, NOW); // 2.5 hours old
  assert.equal(Math.round(t.day), Math.round((16040000 / 155142) * (24 / 2.5)));
  assert.equal(Math.round(t.lastHour), Math.round((217000 / 155142) * 24));
  assert.deepEqual(turnover({ ...r, reserveUsd: 0 }, NOW), { day: null, lastHour: null });
});

test('the wash fingerprint: turnover plus one-sided wallets or few wallets trading a lot', () => {
  const r = poolRow(raw());
  const reasons = washReasons(r, NOW);
  assert.ok(reasons);
  assert.equal(reasons[0], 'traded 103 times its liquidity in 2.5 hours');
  assert.match(reasons[1], /1,996 wallets bought, 14 sold/);

  // A pool 14 minutes old that has traded its liquidity about once.
  const young = poolRow(raw({ pool_created_at: '2026-12-06T04:46:00Z', volume_usd: { m5: '60000', h1: '186000', h24: '186000' } }));
  assert.equal(washReasons(young, NOW)[0], 'traded 1.2 times its liquidity in 14 minutes');

  // Few wallets, thousands of trades.
  const few = poolRow(raw({ transactions: { h24: { buys: 14434, sells: 13024, buyers: 33, sellers: 13, unique_traders: 33 } } }));
  assert.match(washReasons(few, NOW).join(' '), /832 trades per wallet/);

  // Busy but two-sided: a normal pool.
  const normal = poolRow(raw({ transactions: { h24: { buys: 30000, sells: 24000, buyers: 7300, sellers: 6800, unique_traders: 12000 } } }));
  assert.equal(washReasons(normal, NOW), null);

  // One-sided but quiet: not enough turnover.
  const quiet = poolRow(raw({ volume_usd: { h1: '100', h24: '50000' } }));
  assert.equal(washReasons(quiet, NOW), null);
});

test('wallet pattern uses unique traders when the API gives them', () => {
  const w = walletPattern(poolRow(raw()));
  assert.equal(w.buyers, 1996);
  assert.equal(Math.round(w.tradesPerWallet), Math.round(30049 / 2004));
});

test('a pool looks drained when its SOL side is nearly gone', () => {
  const r = poolRow(raw());
  assert.equal(looksDrained(r, 80000), false);
  assert.equal(looksDrained(poolRow(raw({ quote_token_liquidity_usd: '0.00000006' })), 80000), true);
  assert.equal(looksDrained(poolRow(raw({ quote_token_liquidity_usd: '3000' })), 80000), true);
  assert.equal(looksDrained(poolRow(raw({ quote_token_liquidity_usd: '30000' })), 80000), false);
  // Without composition we cannot tell.
  assert.equal(looksDrained({ composition: null }, 80000), false);
});
