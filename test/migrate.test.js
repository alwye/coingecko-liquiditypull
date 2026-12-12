import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrateV1, migrateV2, firstScanAt } from '../src/migrate.js';
import { Store } from '../src/store.js';
import { applyLiquidity } from '../src/chain.js';

const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/record/${name}`, import.meta.url), 'utf8'));
const v1 = fixture('v1-records.json').pools;
const raw = (prefix) => v1.find((p) => p.pool.startsWith(prefix));
const FIRST = Date.parse('2026-12-06T04:52:31.327Z'); // the first scan of the 6 Dec record
const ctx = { firstScanAt: FIRST };
const HISTORY = ['name', 'symbol', 'baseMint', 'image', 'createdAt', 'flaggedAt', 'reasons', 'atFlag', 'rates', 'volume', 'peak', 'last', 'series', 'lastTradeAt', 'owner', 'events', 'drain', 'solSeenAt'];

test('a v1 drain by a wallet-made pool becomes a pull, signers not read yet', () => {
  const r = raw('2AmNoWEh'); // Colossus 2
  const p = migrateV1(r, ctx);
  assert.equal(p.ruleVersion, 1);
  assert.equal(p.status, 'pulled');
  assert.deepEqual(p.pull, {
    at: r.drain.at, seenAt: null, sig: r.drain.tx, signers: null, feePayer: null, byCreator: null,
    solOut: null, shape: null, followUps: [], source: 'v1',
  });
  assert.deepEqual([p.walletMade, p.lpBurned, p.coldStart, p.seenEmpty], [true, false, false, false]);
  assert.deepEqual([p.emptiedAt, p.stoppedAt, p.sol, p.liq], [null, null, [], []]);
  for (const k of ['seenDrained', 'paper', 'paperNow', 'paperResult']) assert.equal(k in p, false, k);
  for (const k of HISTORY) assert.deepEqual(p[k], r[k], k);
});

test('chain fields: LP mint supply at the flag is 0 at the 100 locked units, else not known until the history from creation is read', () => {
  const r = raw('4q7oF4Sk'); // ACR, trading
  const p = migrateV1(r, ctx);
  const c = p.chain;
  // lp_supply - 100 is the LP in supply plus any LP burnt (src/lpstate.js): not taken for the LP mint supply.
  assert.equal(r.chain.lpSupply, 71371422852567);
  assert.equal(c.lpSupplyAtFlag, null);
  // The backfill reads its history from creation and fills it in (built: one create before the flag).
  const q = structuredClone(p);
  applyLiquidity(q, [{ sig: 'create', at: q.flaggedAt - 60_000, kind: 'add', byCreator: true, lpDelta: 71371422852467, lpShare: null, solBefore: 0, solAfter: 593 }], q.flaggedAt, { fromStart: true, done: true, backfill: true });
  assert.equal(q.chain.lpSupplyAtFlag, 71371422852467);
  assert.equal(c.solAtFlag, r.chain.sol);
  assert.equal(c.peakSol, r.chain.sol);
  for (const k of ['creator', 'canonical', 'lpMint', 'solVault', 'coinCreator', 'lpSupply']) assert.equal(c[k], r.chain[k], k);
  for (const k of ['solIsBase', 'lpSupplyNow', 'solNow', 'solAt', 'lastSig']) assert.equal(c[k], null, k);
  assert.equal('sol' in c, false);
  assert.equal(migrateV1(r, ctx).status, 'trading');
  assert.equal(migrateV1(r, ctx).pull, null);
  // A fully withdrawn pool: lp_supply 100, mint supply 0. A failed vault read stays unknown.
  const motes = migrateV1(raw('F4VwAx9T'), ctx).chain;
  assert.deepEqual([motes.lpSupplyAtFlag, motes.solAtFlag, motes.peakSol], [0, null, null]);
});

test('pump.fun pools: LP burned, not wallet-made, and a drained one was emptied by sells', () => {
  const r = raw('CEirCDSk'); // Jesus
  assert.equal(r.chain.lpSupplyAfter, r.chain.lpSupply); // the record's own read: no LP left the pool
  const jesus = migrateV1(r, ctx);
  assert.deepEqual([jesus.walletMade, jesus.lpBurned, jesus.status, jesus.emptiedAt, jesus.pull], [false, true, 'emptied', r.drain.at, null]);
  assert.equal(jesus.chain.lpSupplyAtFlag, 0);
  const qaura = migrateV1(raw('4p7B29rZ'), ctx);
  assert.deepEqual([qaura.walletMade, qaura.lpBurned, qaura.status, qaura.chain.lpSupplyAtFlag], [false, true, 'trading', 0]);
});

test('first-scan flags are late; a pool already empty when first seen stays so', () => {
  const motes = migrateV1(raw('F4VwAx9T'), ctx); // empty at the first scan, pulled hours before
  assert.deepEqual([motes.coldStart, motes.seenEmpty, motes.status], [true, true, 'pulled']);
  assert.ok(motes.pull.at < motes.flaggedAt);
  const alm = migrateV1(raw('2BJULjbN'), ctx);
  assert.deepEqual([alm.coldStart, alm.seenEmpty, alm.status], [true, false, 'pulled']);
  assert.equal(migrateV1(raw('2AmNoWEh'), ctx).coldStart, false);
  // Without the folder's first scan no late flag could be marked: the call is refused (D6).
  assert.throws(() => migrateV1(raw('2BJULjbN')), TypeError);
  assert.throws(() => migrateV1(raw('2BJULjbN'), null), TypeError);
  assert.throws(() => migrateV1(raw('2BJULjbN'), {}), TypeError);
  assert.equal(migrateV1(raw('2BJULjbN'), { firstScanAt: null }).coldStart, false); // an empty folder's ctx
});

test('drained with no time: emptied at an unknown time, seenEmpty as v1 had it', () => {
  const r = raw('F4VwAx9T');
  for (const seenDrained of [true, false]) {
    const p = migrateV1({ ...r, seenDrained, drain: { ...r.drain, at: null, how: 'emptied' } }, ctx);
    assert.deepEqual([p.status, p.emptiedAt, p.pull, p.seenEmpty], ['emptied', null, null, seenDrained]);
  }
  const noDrain = migrateV1({ ...r, drain: null }, ctx);
  assert.deepEqual([noDrain.status, noDrain.emptiedAt, noDrain.pull], ['emptied', null, null]);
});

test('chain never read: walletMade unknown, LP not burned', () => {
  const p = migrateV1({ ...raw('4q7oF4Sk'), chain: null }, ctx);
  assert.deepEqual([p.walletMade, p.lpBurned, p.chain], [null, false, null]);
});

test('a v1 stopped pool stopped at its last read', () => {
  const r = { ...raw('4q7oF4Sk'), status: 'stopped' };
  const p = migrateV1(r, ctx);
  assert.deepEqual([p.status, p.stoppedAt], ['stopped', r.last.at]);
});

test('pure and idempotent', () => {
  for (const r of v1) {
    const before = structuredClone(r);
    const once = migrateV1(r, ctx);
    assert.deepEqual(r, before);
    const twice = migrateV1(once, ctx);
    assert.deepEqual(twice, once);
    assert.equal(JSON.stringify(twice), JSON.stringify(once));
    once.series.push([0, 0, 0, 0]);
    assert.deepEqual(r, before); // no shared arrays
  }
});

test('a v2 record keeps its values; only missing defaults are filled and paper is dropped', () => {
  const p = migrateV1(raw('2AmNoWEh'), ctx);
  Object.assign(p, { status: 'emptied', pull: null, emptiedAt: p.drain.at, coldStart: true, paper: { usd: 50 } });
  delete p.liq;
  delete p.chain.lastSig;
  const again = migrateV1(p, { firstScanAt: 0 });
  const { paper, ...rest } = p;
  assert.ok(paper);
  assert.deepEqual(again, { ...rest, liq: [], chain: { ...p.chain, lastSig: null } });
});

test('firstScanAt is the earliest flag time', () => {
  assert.equal(firstScanAt(v1), FIRST);
  assert.equal(firstScanAt([{ flaggedAt: 5 }, {}, { flaggedAt: 3 }]), 3);
  assert.equal(firstScanAt([]), null);
});

for (const label of ['1055', '1146']) {
  test(`the ${label} copy loads with the same pools and states as v1`, () => {
    const copy = fixture(`copy-${label}.json`);
    const want = fixture(`km-check-${label}.json`).counts;
    const c = { firstScanAt: firstScanAt(copy.pools) };
    assert.equal(c.firstScanAt, FIRST);
    const pools = copy.pools.map((p) => migrateV1(p, c));
    const n = (f) => pools.filter(f).length;
    assert.equal(pools.length, want.files);
    assert.equal(n((p) => p.status === 'pulled') + n((p) => p.status === 'emptied'), want.v1Status.drained);
    assert.equal(n((p) => p.status === 'trading'), want.v1Status.trading);
    assert.equal(n((p) => p.seenEmpty), want.seenDrained.n);
    // pump.fun pools carry lpBurned: 3 at 10:55, 4 at 11:46. Their drained ones were emptied.
    assert.equal(n((p) => p.lpBurned), label === '1055' ? 3 : 4);
    assert.equal(n((p) => p.status === 'emptied'), want.canonicalNotSeenDrained.drained);
    assert.ok(pools.filter((p) => p.status === 'emptied').every((p) => p.lpBurned && p.emptiedAt));
    // The 04:52:31 scan: 22 flags, 11 of them neither already empty nor pump.fun.
    assert.equal(n((p) => p.coldStart), 22);
    assert.equal(n((p) => p.coldStart && !p.seenEmpty && !p.lpBurned), 11);
    assert.equal(want.firstScanCounted, 11);
  });
}

// QRL, from the live record: its creator withdrew 90% (with a sell, 568.7 SOL out) and then the rest
// (6.34 SOL) 56 s later, both before the flag.
const QRL = fixture('qrl-pulled-before-flag.json');
const T12 = Date.parse('2026-12-12T02:00:00Z');

test('migrateV2: a pull before the flag is picked again from the stored history: the withdraw that emptied the vault', () => {
  const before = structuredClone(QRL);
  const p = migrateV2(QRL, { now: T12 });
  assert.deepEqual(QRL, before); // pure
  assert.deepEqual([p.pull.sig.slice(0, 6), p.pull.at, p.pull.solOut, p.pull.shape, p.pull.byCreator, p.pull.seenAt, p.pull.source],
    ['2QhmkB', Date.parse('2026-12-07T13:19:02Z'), 568.738278702, 'withdraw + sell', true, null, 'chain']);
  assert.deepEqual(p.pull.followUps.map((f) => [f.sig.slice(0, 6), f.solOut]), [['5uJafv', 6.33642124]]);
  assert.equal(p.changedAt, T12);
  assert.deepEqual([p.status, p.seenEmpty, p.lpBurned], ['pulled', true, false]);
  // Once picked, it stays.
  assert.equal(migrateV2(p, { now: T12 + 1 }), p);
  // Without now (replay), changedAt stays as recorded.
  assert.equal(migrateV2(QRL).changedAt, QRL.changedAt);
  // Left alone: a pull seen live, a pull after the flag, a v1 pull, a pool not pulled.
  for (const q of [
    { ...QRL, pull: { ...QRL.pull, seenAt: QRL.pull.at } },
    { ...QRL, flaggedAt: QRL.pull.at - 1 },
    { ...QRL, pull: { ...QRL.pull, source: 'v1' } },
    { ...QRL, status: 'trading' },
    { ...QRL, seenEmpty: false },
  ]) assert.equal(migrateV2(q, { now: T12 }), q);
});

test('Store: a record whose pull before the flag moves is written by the next flush, and is stable after', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-migrate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'pools'));
  const { _source, ...rec } = QRL;
  const file = path.join(dir, 'pools', `${rec.pool}.json`);
  fs.writeFileSync(file, JSON.stringify(rec));
  const quiet = { info() {}, warn() {}, error() {} };
  const a = new Store(dir, { log: quiet, now: () => T12 });
  assert.equal(a.get(rec.pool).pull.sig.slice(0, 6), '2QhmkB');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pull.sig.slice(0, 6), '5uJafv'); // not written on load
  assert.equal(a.flush(), 1);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([saved.pull.sig.slice(0, 6), saved.changedAt], ['2QhmkB', T12]);
  const b = new Store(dir, { log: quiet, now: () => T12 + 60_000 });
  assert.equal(b.flush(), 0);
  assert.equal(b.get(rec.pool).changedAt, T12);
});
