import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { api, ApiError, BudgetError, checkLedger, keepUsage, loadUsage, saveUsage, usageToday } from '../src/cg.js';
import { config } from '../src/config.js';
import { utcDay } from '../src/util.js';

// Replies saved from the Coingecko API on 6 Dec 2026 (each has its own _source).
const saved = JSON.parse(fs.readFileSync(new URL('./fixtures/check/cg.json', import.meta.url), 'utf8')).replies;
const BG_POOLS = saved.find((r) => r.name === 'BG_token_pools');
const LP_MINT_404 = saved.find((r) => r.name === 'BG_lpmint_token_pools');
const BG_MINT = '41vBvTXYj6k4nUEZNWv6KEQiDo1J6GjJ2D6Yq3BiVYVR';
const BG_LP_MINT = 'BJa95jY6XtqNBwVW4saijkYxAwECxQDkLdDasRfp2sPq';
const BG_POOL = '9g86ugFr5WvqxVjavzey9g2acEeMzbgtFH7PUXcCuSp1';

const reply = (r) => () => new Response(JSON.stringify(r.reply), { status: r.status, headers: { 'content-type': 'application/json' } });
const status = (n) => () => new Response(null, { status: n });
const offline = () => { throw new TypeError('fetch failed'); };

// No network: every test answers from this list, in order, and records what was asked.
const realFetch = globalThis.fetch;
let queue = [];
let asked = [];
test.beforeEach(() => {
  queue = [];
  asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push({ url: String(url), init });
    const next = queue.shift();
    if (!next) throw new Error('unexpected request');
    return next();
  };
});
test.after(() => { globalThis.fetch = realFetch; });

const today = () => utcDay(Date.now());
const delta = (before) => {
  const now = usageToday();
  const ep = {};
  for (const [k, n] of Object.entries(now.byEndpoint)) if (n !== (before.byEndpoint[k] ?? 0)) ep[k] = n - (before.byEndpoint[k] ?? 0);
  return { calls: now.calls - before.calls, errors: now.errors - before.errors, byEndpoint: ep };
};

test('tokenPools asks for the mint pools and counts one credit under tokens/pools', async () => {
  queue = [reply(BG_POOLS)];
  const before = usageToday();
  const body = await api.tokenPools(BG_MINT, { retries: 0 });
  assert.deepEqual(body, BG_POOLS.reply);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].url.endsWith(`/onchain/networks/solana/tokens/${BG_MINT}/pools?include=base_token%2Cquote_token%2Cdex`));
  assert.equal(asked[0].init.redirect, 'error');
  assert.deepEqual(delta(before), { calls: 1, errors: 0, byEndpoint: { 'tokens/pools': 1 } });
  const u = usageToday();
  assert.equal(u.credits, u.calls);
  assert.ok(u.lastOkAt >= u.lastCallAt);
});

test('every attempt is a credit: a 429 and its retry cost two', async () => {
  queue = [status(429), reply(BG_POOLS)];
  const before = usageToday();
  const body = await api.tokenPools(BG_MINT, { retries: 1 });
  assert.equal(body.data[0].attributes.address, BG_POOL);
  assert.equal(asked.length, 2);
  assert.deepEqual(delta(before), { calls: 2, errors: 1, byEndpoint: { 'tokens/pools': 2 } });
});

test('ApiError keeps the HTTP status and a 404 is never retried', async () => {
  queue = [reply(LP_MINT_404), reply(LP_MINT_404), reply(LP_MINT_404)];
  const before = usageToday();
  await assert.rejects(api.tokenPools(BG_LP_MINT, { retries: 2 }), (e) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.name, 'ApiError');
    assert.equal(e.status, 404);
    return true;
  });
  assert.equal(asked.length, 1);
  assert.deepEqual(delta(before), { calls: 1, errors: 1, byEndpoint: { 'tokens/pools': 1 } });
});

test('retries: 0 makes one request on a 429, a 5xx or a network error', async () => {
  for (const [answer, check] of [
    [status(429), (e) => e instanceof ApiError && e.status === 429],
    [status(503), (e) => e instanceof ApiError && e.status === 503],
    [offline, (e) => e instanceof TypeError],
  ]) {
    queue = [answer, reply(BG_POOLS)];
    asked = [];
    const before = usageToday();
    await assert.rejects(api.pools([BG_POOL], { retries: 0 }), check);
    assert.equal(asked.length, 1);
    assert.deepEqual(delta(before), { calls: 1, errors: 1, byEndpoint: { 'pools/multi': 1 } });
  }
});

test('each endpoint is counted under its own name', async () => {
  queue = [reply(BG_POOLS), reply(BG_POOLS), reply(BG_POOLS), reply(BG_POOLS)];
  const before = usageToday();
  await api.megafilter({ page: 1, networks: 'solana' }, { retries: 0 });
  await api.pools([BG_POOL], { retries: 0 });
  await api.liquidityEvents(BG_POOL, undefined, { retries: 0 });
  await api.tokenPools(BG_MINT, { retries: 0 });
  assert.deepEqual(delta(before).byEndpoint, { megafilter: 1, 'pools/multi': 1, liquidity_events: 1, 'tokens/pools': 1 });
  assert.ok(asked[0].url.endsWith('/onchain/pools/megafilter?page=1&networks=solana'));
  assert.ok(asked[1].url.endsWith(`/onchain/networks/solana/pools/multi/${BG_POOL}?include=base_token%2Cquote_token&include_composition=true`));
  assert.ok(asked[2].url.endsWith(`/onchain/networks/solana/pools/${BG_POOL}/liquidity_events?per_page=50`));
});

test('a bad address throws before any request', () => {
  const before = usageToday();
  assert.throws(() => api.tokenPools('not-an-address'), /not a Solana address/);
  assert.throws(() => api.pools([BG_POOL, 'x']), /not a Solana address/);
  assert.equal(asked.length, 0);
  assert.deepEqual(delta(before), { calls: 0, errors: 0, byEndpoint: {} });
});

test('checkLedger keeps the check credits as checkCalls for today only', () => {
  checkLedger.set({ day: today(), credits: 7 });
  assert.deepEqual(checkLedger.get(), { day: today(), credits: 7 });
  assert.equal(usageToday().checkCalls, 7);
  checkLedger.set({ day: '2026-12-05', credits: 99 });
  checkLedger.set({ day: today(), credits: Number.NaN });
  assert.equal(usageToday().checkCalls, 7);
  assert.equal(usageToday().checkCap, config.checkCallsPerDay);
});

test('loadUsage takes only today and finite numbers', () => {
  const before = usageToday();
  loadUsage({ day: '2026-12-05', calls: 999, checkCalls: 999 });
  assert.deepEqual(usageToday(), before);
  loadUsage({ day: today(), calls: 40, errors: 'x', checkCalls: 3, byEndpoint: { megafilter: 30, 'pools/multi': 'y' } });
  const u = usageToday();
  assert.equal(u.calls, 40);
  assert.equal(u.errors, before.errors);
  assert.equal(u.checkCalls, 3);
  assert.equal(u.byEndpoint.megafilter, 30);
  assert.equal(u.byEndpoint['pools/multi'], before.byEndpoint['pools/multi']);
});

test('usage.json is read on start and written back', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-cg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'usage.json');
  fs.writeFileSync(file, JSON.stringify({ day: today(), calls: 12, errors: 1, byEndpoint: { megafilter: 5, 'tokens/pools': 7 }, checkCalls: 7 }));
  keepUsage(dir);
  const u = usageToday();
  assert.equal(u.calls, 12);
  assert.equal(u.checkCalls, 7);
  assert.equal(u.byEndpoint.megafilter, 5);
  assert.equal(u.byEndpoint['tokens/pools'], 7);
  checkLedger.set({ day: today(), credits: 8 });
  assert.equal(saveUsage(), true);
  const back = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(back.calls, 12);
  assert.equal(back.checkCalls, 8);
  assert.equal(back.byEndpoint['tokens/pools'], 7);
});

test('past the daily cap a call throws BudgetError and costs nothing', async () => {
  loadUsage({ day: today(), calls: config.maxCallsPerDay });
  queue = [reply(BG_POOLS)];
  const before = usageToday();
  await assert.rejects(api.tokenPools(BG_MINT, { retries: 2 }), (e) => e instanceof BudgetError && e.name === 'BudgetError');
  assert.equal(asked.length, 0);
  assert.deepEqual(delta(before), { calls: 0, errors: 0, byEndpoint: {} });
  loadUsage({ day: today(), calls: 0 });
});
