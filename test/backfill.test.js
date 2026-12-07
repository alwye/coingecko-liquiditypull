import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { backfill, backfillLine, backfillTargets, followed } from '../src/backfill.js';

// v1 records as the live record wrote them, and the LP mints' whole histories read on Solana.
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const ALM = fixture('chain/alm.json');
const XM = fixture('chain/x-money.json');
const V1 = fixture('record/v1-records.json').pools;
const XM_V1 = fixture('record/copy-1146.json').pools.find((p) => p.symbol === 'X Money');
const APP = fileURLToPath(new URL('..', import.meta.url));

const quiet = { info() {}, warn() {}, error() {} };
const NOW = Date.parse('2026-12-06T12:30:00Z'); // after both histories were read (12:29 UTC)
const sigOf = (f, prefix) => f.signatures.find((s) => s.signature.startsWith(prefix)).signature;

function folder(t, pools) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-backfill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'pools'));
  for (const p of pools) fs.writeFileSync(path.join(dir, 'pools', `${p.pool}.json`), JSON.stringify(p, null, 2));
  return dir;
}

const files = (dir) => Object.fromEntries(fs.readdirSync(path.join(dir, 'pools')).sort().map((f) => [f, fs.readFileSync(path.join(dir, 'pools', f), 'utf8')]));
const onDisk = (dir, pool) => JSON.parse(fs.readFileSync(path.join(dir, 'pools', `${pool}.json`), 'utf8'));

// Solana with the saved histories. Any other LP mint gets HTTP 429, as the public RPC gives when busy;
// a signature in `missing` is a transaction the RPC cannot return yet.
function fakeSolana(histories, { missing = new Set() } = {}) {
  const calls = [];
  const byMint = new Map(histories.map((f) => [f.pool.lpMint, f]));
  const rpc = async (method, params, opts = {}) => {
    calls.push({ method, lane: opts.lane, params });
    if (method === 'getSignaturesForAddress') {
      const f = byMint.get(params[0]);
      if (!f) throw Object.assign(new Error('rpc getSignaturesForAddress HTTP 429'), { status: 429 });
      const { before, until, limit } = params[1];
      let list = before ? f.signatures.slice(f.signatures.findIndex((s) => s.signature === before) + 1) : f.signatures;
      const stop = until ? list.findIndex((s) => s.signature === until) : -1;
      if (stop >= 0) list = list.slice(0, stop);
      return list.slice(0, limit);
    }
    if (method === 'getTransaction') {
      if (missing.has(params[0])) return null;
      for (const f of histories) {
        const tx = f.txs.find((x) => x.transaction.signatures[0] === params[0]);
        if (tx) return tx;
      }
      return null;
    }
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, calls };
}

test('the backfill confirms ALM\'s and X Money\'s v1 pulls from their LP-mint histories; a second run changes nothing', async (t) => {
  const dir = folder(t, [...V1, XM_V1]);
  const store = new Store(dir, { log: quiet });
  // v1 pulls without signers; MOTES (seen empty), the pump.fun pools and the pools still trading are left out.
  const targets = backfillTargets(store.all(), NOW);
  assert.deepEqual(targets.map((p) => p.symbol).sort(), ['ALM', 'Colossus 2', 'X Money']);
  assert.equal(targets[0].symbol, 'Colossus 2'); // newest flag first
  const colossus = targets[0].pool;
  const colossusFile = files(dir)[`${colossus}.json`];

  const { rpc, calls } = fakeSolana([ALM, XM]);
  const report = await backfill({ store, rpc, now: () => NOW, log: quiet, gapMs: 0 });
  const { items, ...counts } = report;
  assert.deepEqual(counts, {
    pools: 3, read: 2, failed: 1, partial: 0, v1Pulls: 2, confirmed: 2, changed: 0, sigChanged: 0, timeChanged: 0, maxShiftS: 0,
    emptied: 0, alreadyEmpty: 0, pullFound: 0, chainPulls: 2, byCreator: 2, shapes: { withdraw: 2 }, stopped: false,
  });
  assert.equal(backfillLine(report), 'creator signed 2 of 2 pulls; shapes: withdraw 2');
  assert.deepEqual(items.map((i) => [i.symbol, i.outcome]).sort(), [['ALM', 'confirmed'], ['X Money', 'confirmed']]);
  assert.ok(calls.every((c) => c.lane === 'bg'));
  assert.ok(calls.filter((c) => c.method === 'getSignaturesForAddress').every((c) => !c.params[1].until)); // from creation

  const alm = onDisk(dir, ALM.pool.pool);
  assert.equal(alm.status, 'pulled');
  assert.deepEqual(alm.pull, {
    at: Date.parse('2026-12-06T05:26:39Z'), seenAt: null, sig: sigOf(ALM, '2wbky8ha'), signers: [ALM.pool.creator], feePayer: ALM.pool.creator,
    byCreator: true, solOut: 999.978123823, shape: 'withdraw', followUps: [], source: 'chain',
  });
  assert.deepEqual([alm.chain.lastSig, alm.chain.lpSupplyNow, alm.changedAt], [sigOf(ALM, '2wbky8ha'), 0, NOW]);
  assert.deepEqual(alm.liq.map((e) => [e.kind, e.seenAt]), [['add', null], ['remove', null]]);
  assert.equal(alm.paper, undefined);

  const xm = onDisk(dir, XM.pool.pool);
  assert.deepEqual([xm.status, xm.pull.sig, xm.pull.at, xm.pull.seenAt, xm.pull.byCreator, xm.pull.solOut], ['pulled', sigOf(XM, 'EbwCCefv'), Date.parse('2026-12-06T06:34:22Z'), null, true, 1477.28247879]);
  // The newest signature is a failed transaction: the history is read up to it.
  assert.deepEqual([xm.chain.lastSig, xm.chain.lpSupplyNow], [sigOf(XM, '36tiR2VC'), 0]);
  assert.equal(xm.liq.length, 6); // the removes before the flag are history, not the pull
  assert.equal(files(dir)[`${colossus}.json`], colossusFile); // the failed read changed nothing

  // Again, on the folder as saved: only the failed pool is read, and nothing changes.
  const saved = files(dir);
  const again = new Store(dir, { log: quiet });
  assert.deepEqual(backfillTargets(again.all(), NOW).map((p) => p.pool), [colossus]);
  const second = await backfill({ store: again, rpc, now: () => NOW + 60_000, log: quiet, gapMs: 0 });
  assert.deepEqual([second.pools, second.read, second.failed, second.items.length], [1, 0, 1, 0]);
  assert.deepEqual(files(dir), saved);
});

test('a pull the vault fallback saw (no time, only seenAt) is confirmed by the chain pull just before it, and keeps seenAt', async (t) => {
  // The ALM record with its pull as the vault fallback writes it (tracker.js fallback), 50 s after the block at 05:26:39.
  const fallback = async (seenAt) => {
    const store = new Store(folder(t, [V1.find((p) => p.symbol === 'ALM')]), { log: quiet });
    const p = store.get(ALM.pool.pool);
    p.pull = { at: null, seenAt, sig: null, signers: null, feePayer: null, byCreator: null, solOut: null, shape: null, followUps: [], source: 'v1' };
    const report = await backfill({ store, rpc: fakeSolana([ALM]).rpc, now: () => NOW, log: quiet, gapMs: 0, pools: [p] });
    return [report.confirmed, report.changed, p.pull.source, p.pull.sig, p.pull.at, p.pull.seenAt];
  };
  const at = Date.parse('2026-12-06T05:26:39Z');
  const seenAt = Date.parse('2026-12-06T05:27:29Z');
  assert.deepEqual(await fallback(seenAt), [1, 0, 'chain', sigOf(ALM, '2wbky8ha'), at, seenAt]);
  // Seen more than 10 min after the block, or before it: another pull.
  assert.deepEqual(await fallback(at + 11 * 60_000), [0, 1, 'chain', sigOf(ALM, '2wbky8ha'), at, null]);
  assert.deepEqual(await fallback(at - 30_000), [0, 1, 'chain', sigOf(ALM, '2wbky8ha'), at, null]);
});

test('a history read that stops before the newest signature changes nothing and is read again next time', async (t) => {
  const almV1 = V1.find((p) => p.symbol === 'ALM');
  const dir = folder(t, [almV1]);
  const before = files(dir);
  const store = new Store(dir, { log: quiet });
  const { rpc } = fakeSolana([ALM], { missing: new Set([sigOf(ALM, '2wbky8ha')]) });
  const report = await backfill({ store, rpc, now: () => NOW, log: quiet, gapMs: 0 });
  assert.deepEqual([report.read, report.partial, report.failed], [0, 1, 0]);
  assert.deepEqual(files(dir), before);
  assert.deepEqual(backfillTargets(store.all(), NOW).map((p) => p.symbol), ['ALM']);
});

test('a v1 pull whose LP was withdrawn before the flag is marked seenEmpty, not given a chain pull (MOTES)', async (t) => {
  // MOTES: made at 00:26:48, all LP removed by its creator at 00:43:29, flagged at 04:52:31; v1 saw it drained.
  const MOTES = fixture('backfill/motes.json');
  const dir = folder(t, [MOTES.record]);
  const store = new Store(dir, { log: quiet });
  const p = store.get(MOTES.pool.pool);
  assert.deepEqual([p.status, p.seenEmpty, p.pull.source], ['pulled', true, 'v1']);
  assert.deepEqual(backfillTargets(store.all(), NOW), []); // seen empty: never queued
  const { rpc } = fakeSolana([MOTES]);
  const report = await backfill({ store, rpc, now: () => NOW, log: quiet, gapMs: 0, pools: [p] });
  assert.deepEqual([report.read, report.v1Pulls, report.alreadyEmpty, report.emptied, report.chainPulls], [1, 1, 1, 0, 0]);
  const saved = onDisk(dir, MOTES.pool.pool);
  assert.deepEqual([saved.status, saved.seenEmpty, saved.pull.source, saved.pull.sig], ['pulled', true, 'v1', sigOf(MOTES, '46kJ87nZ')]);
  assert.deepEqual(saved.liq.map((e) => [e.kind, e.at, e.lpShare, e.byCreator, e.seenAt]), [
    ['add', Date.parse('2026-12-06T00:26:48Z'), null, true, null],
    ['remove', Date.parse('2026-12-06T00:43:29Z'), 1, true, null],
  ]);
  assert.deepEqual([saved.chain.lpSupplyNow, saved.chain.lastSig], [0, sigOf(MOTES, '5A7CC8tw')]);
});

test('pools the watch still follows are left to it: trading, quiet, and pulled less than 11 min ago', (t) => {
  const almV1 = V1.find((p) => p.symbol === 'ALM');
  const store = new Store(folder(t, [almV1]), { log: quiet });
  const alm = store.get(almV1.pool);
  const pulledAt = almV1.drain.at;
  assert.equal(followed(alm, pulledAt + 5 * 60_000), true);
  assert.deepEqual(backfillTargets(store.all(), pulledAt + 5 * 60_000), []);
  assert.equal(followed(alm, pulledAt + 12 * 60_000), false);
  assert.deepEqual(backfillTargets(store.all(), pulledAt + 12 * 60_000).map((p) => p.symbol), ['ALM']);
  const acr = V1.find((p) => p.symbol === 'ACR');
  assert.equal(followed({ ...acr, status: 'quiet' }, NOW), true);
});

test('stops between pools when asked; the pools not read stay as they were', async (t) => {
  const dir = folder(t, [...V1, XM_V1]);
  const before = files(dir);
  const store = new Store(dir, { log: quiet });
  const { rpc } = fakeSolana([ALM, XM]);
  let read = 0;
  const report = await backfill({ store, rpc, now: () => NOW, log: quiet, gapMs: 0, stop: () => read >= 1, onPool: (item) => { if (item.outcome !== 'failed') read++; } });
  assert.equal(report.stopped, true);
  assert.equal(report.read, 1);
  const changed = Object.keys(before).filter((f) => files(dir)[f] !== before[f]);
  assert.equal(changed.length, 1);
});

test('scripts/backfill.mjs refuses a folder whose server.pid names a running process', (t) => {
  const dir = folder(t, [V1.find((p) => p.symbol === 'ALM')]);
  fs.writeFileSync(path.join(dir, 'server.pid'), `${process.pid}\n`); // this test process: running
  const before = files(dir);
  const out = spawnSync(process.execPath, ['scripts/backfill.mjs', dir], { cwd: APP, encoding: 'utf8', timeout: 20_000 });
  assert.equal(out.status, 1);
  assert.match(out.stderr, /is running on/);
  assert.deepEqual(files(dir), before);
  assert.equal(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8').trim(), String(process.pid));
});
