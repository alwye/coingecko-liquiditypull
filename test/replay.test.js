import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http, { request as namedRequest } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import {
  snapshotFromDir, buildSnapshot, thin, writeSnapshot, encodeSnapshot, fitSnapshot, loadSnapshot, ReplayStore, blockNetwork, blockedCalls, SNAPSHOT_MAX_BYTES, clampToEnd,
} from '../src/replay.js';
import { migrateV1, firstScanAt } from '../src/migrate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// A data folder from the 6 Dec record: two v1 records as written, one v2 record and creators,
// events, state and new-pool rows. Each file says where its values come from (_source).
const FIXTURE = path.join(here, 'fixtures', 'replay', 'datadir');
const NOW = Date.parse('2026-12-06T14:21:42Z');
const KUMA = '2dQNbQj7HnjEJNCRvMcF66iyTbmr6yU6MfofXmaBVrw2';
const ACR = '4qep2w5SvkuQ5kZZ5U5H6EahzDbQQ5PRyEYqsxv93SGP';
const MOTES = 'F4VwAx9TpXPnmMLSi9Ktf9wmwQHK7dtkptKqjR3Z3UAo';
const CREATOR = 'D9VrdH5hA2beXEpai9yADSw6QSFB4DxpyEB6MUEVGVUJ';
const SIG = '26GQ2hPvxabhrgzGR6dc9Yc9yXcoSDCZXdnt3use5i2DVSgv5XNvxBJLggokDFNq4dZ4qjCKX2c6cPD1xoFkCLdG';
const PULL_AT = 1796556230000;

const raw = (pool) => JSON.parse(fs.readFileSync(path.join(FIXTURE, 'pools', `${pool}.json`), 'utf8'));
const find = (snap, pool) => snap.pools.find((p) => p.pool === pool);

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-replay-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a snapshot keeps the fields the pages read and nothing else', () => {
  const snap = snapshotFromDir(FIXTURE, { now: NOW });
  // state: the watch's start and gaps, which /api/record shows (D7), in replay too.
  assert.deepEqual(Object.keys(snap), ['attribution', 'meta', 'pools', 'creators', 'events', 'newpools', 'state']);
  assert.deepEqual(snap.attribution, { text: 'Powered by Coingecko API', url: 'https://www.coingecko.com/en/api/' });
  assert.deepEqual(snap.pools.map((p) => p.pool), [MOTES, KUMA, ACR]); // oldest flag first
  for (const p of snap.pools) {
    for (const k of ['owner', 'ownerAt', 'events', 'paper', 'paperNow', 'paperResult', 'image', 'peak', '_source']) {
      assert.equal(k in p, false, `${p.symbol} keeps ${k}`);
    }
    assert.equal('priceQuote' in p.last || 'fdvUsd' in p.last, false);
    assert.deepEqual(Object.keys(p.volume), ['lifeUsd', 'exact']);
  }
  const kuma = find(snap, KUMA);
  assert.equal(kuma.status, 'pulled');
  assert.deepEqual(kuma.pull, {
    at: PULL_AT, seenAt: 1796556230866, sig: SIG, signers: [CREATOR], feePayer: CREATOR, byCreator: true, solOut: 840.970791769,
    shape: 'withdraw', source: 'chain', followUps: [],
  });
  assert.deepEqual(kuma.liq.map((l) => [l.kind, l.lpShare, l.solOut, l.sellInTx]), [['remove', 1, 840.970791769, false]]);
  assert.deepEqual(Object.keys(kuma.chain), ['creator', 'canonical', 'lpMint', 'solVault', 'solIsBase', 'coinCreator', 'lpSupplyAtFlag', 'lpSupplyNow', 'solAtFlag', 'peakSol', 'solNow', 'solAt', 'lastSig']);
  // A v2 record drops v1 history; a v1 record that was not migrated keeps what migrateV1 reads.
  for (const k of ['drain', 'seenDrained', 'solSeenAt']) assert.equal(k in kuma, false);
  const motes = find(snap, MOTES);
  assert.equal(motes.seenDrained, true);
  assert.deepEqual(motes.drain, { at: raw(MOTES).drain.at, tx: raw(MOTES).drain.tx, how: raw(MOTES).drain.how });
  assert.equal(motes.chain.lpSupply, 100);
});

test('the SOL series is cut to 300 points around the pull; the USD series stays only without one', () => {
  const snap = snapshotFromDir(FIXTURE, { now: NOW });
  const before = raw(KUMA).sol;
  const kuma = find(snap, KUMA);
  assert.equal(before.length, 330);
  assert.equal(kuma.sol.length, 300);
  // Times to the second and SOL to 0.001; an amount under 0.0005 that is not 0 keeps 2 digits.
  assert.deepEqual(kuma.sol[0], [Math.round(before[0][0] / 1000) * 1000, Number(before[0][1].toFixed(3))]);
  assert.deepEqual(kuma.sol.at(-2), [1796556224000, 840.971]); // the peak, the last read before the pull
  assert.deepEqual(kuma.sol.at(-1), [1796556231000, 1e-9]); // the first read after it: 1 lamport, not 0
  assert.ok(kuma.sol.every((x, i) => i === 0 || x[0] >= kuma.sol[i - 1][0]));
  assert.equal('series' in kuma, false);
  assert.equal(find(snap, ACR).series.length, raw(ACR).series.length);
  assert.equal(snapshotFromDir(FIXTURE, { now: NOW, maxPoints: 100 }).pools[1].sol.length, 100);
});

test('thin keeps the first, the last, the peak and the points on each side of a mark', () => {
  const pts = Array.from({ length: 1000 }, (_, i) => [i * 1000, i === 700 ? 99 : 1]);
  const out = thin(pts, 50, [500_500]);
  assert.ok(out.length <= 50);
  for (const i of [0, 500, 501, 700, 999]) assert.ok(out.includes(pts[i]), `point ${i}`);
  assert.ok(out.every((x, i) => i === 0 || x[0] > out[i - 1][0]));
  assert.deepEqual(thin(pts.slice(0, 10), 50), pts.slice(0, 10));
  assert.deepEqual(thin(null, 50), []);
});

test('creators of recorded pools, the last events and a daily count of new pools', () => {
  const snap = snapshotFromDir(FIXTURE, { now: NOW });
  // Only wallets that made a recorded pool, with the history fields only.
  assert.deepEqual(snap.creators, { [CREATOR]: { made: 1, withdrawn: 0, open: 1, readAt: 1796554645030 } });
  assert.deepEqual(snap.events.map((e) => e.type), ['flag', 'flag', 'pull']);
  assert.deepEqual(snap.events[2], {
    type: 'pull', t: 1796556230866, pool: KUMA, symbol: 'クマ', sig: SIG, at: PULL_AT, signers: [CREATOR], byCreator: true, solOut: 840.970791769, lpShare: 1, shape: 'withdraw',
  });
  // Two pools logged (one made by a wallet), and two LP re-reads, one of them without a type.
  assert.deepEqual(snap.newpools, { days: [{ day: '2026-12-06', pools: 2, walletMade: 1, rereads: 2 }] });
});

test('meta runs from the first flag to the last thing recorded, never past now', () => {
  assert.deepEqual(snapshotFromDir(FIXTURE, { now: NOW }).meta, { from: 1796532751327, to: 1796566451287, exportedAt: NOW, version: 1 });
  // At 14:10 UTC the ACR reads of 14:14 are in the future; the last scan (state.json) is the latest.
  assert.equal(snapshotFromDir(FIXTURE, { now: Date.parse('2026-12-06T14:10:00Z') }).meta.to, 1796565544953);
  assert.deepEqual(buildSnapshot({}, { now: NOW }).meta, { from: null, to: NOW, exportedAt: NOW, version: 1 });
});

test('migrateV1 runs on each record with all records; a failure keeps the record and says so', () => {
  const seen = [];
  const migrate = (p, all) => {
    seen.push(all.length);
    return p.ruleVersion ? p : { ...p, ruleVersion: 1, seenEmpty: !!p.seenDrained };
  };
  const snap = snapshotFromDir(FIXTURE, { now: NOW, migrate });
  assert.deepEqual(seen, [3, 3, 3]);
  const motes = find(snap, MOTES);
  assert.equal(motes.seenEmpty, true);
  assert.equal('seenDrained' in motes || 'drain' in motes, false);

  const warnings = [];
  const failed = snapshotFromDir(FIXTURE, { now: NOW, warn: (m) => warnings.push(m), migrate: () => { throw new Error('half written'); } });
  assert.equal(failed.pools.length, 3);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /half written/);
});

test('unreadable files are skipped and named, events keep the last 2,000, new pools count once', () => {
  withTempDir((dir) => {
    fs.cpSync(FIXTURE, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pools', 'junk.json'), '{not json');
    const lines = Array.from({ length: 2050 }, (_, i) => JSON.stringify({ type: 'flag', t: NOW - (2050 - i) * 1000, pool: KUMA, symbol: 'クマ' }));
    fs.writeFileSync(path.join(dir, 'events.jsonl'), `${lines.join('\n')}\n{"type":"pull","t":17965`);
    // Next day: a re-read of a pool logged the day before, and the same pool logged again.
    const next = [{ type: 'lp', pool: KUMA, at: NOW + 86_400_000, lpSupply: 100 }, { type: 'pool', pool: KUMA, mint: 'HAw2FEpWLreGTZV3EZ7JvCouienZvSbo7XZPVFoce8e', walletMade: true }];
    fs.writeFileSync(path.join(dir, 'newpools', '2026-12-07.jsonl'), next.map((r) => JSON.stringify(r)).join('\n'));
    const warnings = [];
    const snap = snapshotFromDir(dir, { now: NOW, warn: (m) => warnings.push(m) });
    assert.equal(snap.pools.length, 3);
    assert.equal(snap.events.length, 2000);
    assert.equal(snap.events[0].t, NOW - 2000 * 1000);
    assert.equal(snap.events.at(-1).t, NOW - 1000);
    assert.deepEqual(snap.newpools.days[1], { day: '2026-12-07', pools: 0, walletMade: 0, rereads: 1 });
    assert.equal(warnings.length, 2);
    assert.match(warnings.join('\n'), /junk\.json/);
    assert.match(warnings.join('\n'), /events\.jsonl: skipped 1/);
  });
});

test('writeSnapshot gzips, loadSnapshot reads it back and rejects an unknown version', () => {
  withTempDir((dir) => {
    const snap = snapshotFromDir(FIXTURE, { now: NOW });
    const file = path.join(dir, 'replay', 'record-2026-12-06.json.gz');
    const { bytes } = writeSnapshot(snap, file);
    const buf = fs.readFileSync(file);
    assert.equal(buf.length, bytes);
    assert.deepEqual([buf[0], buf[1]], [0x1f, 0x8b]);
    assert.deepEqual(loadSnapshot(file), snap);
    const v2 = path.join(dir, 'v2.json.gz');
    writeSnapshot({ ...snap, meta: { ...snap.meta, version: 2 } }, v2);
    assert.throws(() => loadSnapshot(v2), /unknown snapshot version 2 \(this server reads version 1\)/);
    const text = path.join(dir, 'text-version.json.gz');
    writeSnapshot({ ...snap, meta: { ...snap.meta, version: '1' } }, text);
    assert.throws(() => loadSnapshot(text), /unknown snapshot version "1"/);
    const holes = path.join(dir, 'holes.json.gz');
    writeSnapshot({ ...snap, pools: [snap.pools[0], null] }, holes);
    assert.throws(() => loadSnapshot(holes), /pool 1 is not a pool record/);
    const endless = path.join(dir, 'endless.json.gz');
    writeSnapshot({ ...snap, meta: { ...snap.meta, to: null } }, endless);
    assert.throws(() => loadSnapshot(endless), /no end time/);
    const plain = path.join(dir, 'plain.json');
    fs.writeFileSync(plain, JSON.stringify(snap));
    assert.equal(loadSnapshot(plain).pools.length, 3);
  });
});

test('ReplayStore reads like Store and refuses to save', () => {
  const store = new ReplayStore(snapshotFromDir(FIXTURE, { now: NOW }));
  assert.equal(store.all().length, 3);
  assert.equal(store.has(KUMA), true);
  assert.equal(store.get(KUMA).status, 'pulled');
  assert.equal(store.get('nope'), null);
  assert.throws(() => store.save(store.get(KUMA)), /read-only/);
  assert.equal(store.meta.to, 1796566451287);
  assert.deepEqual(Object.keys(store.creators), [CREATOR]);
  assert.deepEqual(store.creator(CREATOR), { made: 1, withdrawn: 0, open: 1, burned: 0, unclear: 0, unclearPools: [], readAt: store.creators[CREATOR].readAt });
  assert.equal(store.creator('nope'), null);
});

// The 12 Dec recording ends at 14:36:40.947 UTC, and Miami G20's last SOL read, at that time, was written as
// 14:36:41 (to the second). The chart then read "Last read 14:36:41 UTC", after the recording's end.
test('ReplayStore moves a chart point written after the recording\'s end back to the end', () => {
  const snap = snapshotFromDir(FIXTURE, { now: NOW });
  const to = snap.meta.to;
  const p = find(snap, KUMA);
  const before = p.sol.slice(0, -1);
  p.sol = [...before, [Math.round(to / 1000) * 1000 + 1000, 1.5]];
  p.series = [[to - 60_000, 10, 0.1, 5], [to + 500, 11, 0.1, 6]];
  const store = new ReplayStore(snap);
  const got = store.get(KUMA);
  assert.deepEqual(got.sol.slice(0, -1), before);
  assert.deepEqual(got.sol.at(-1), [to, 1.5]);
  assert.deepEqual(got.series, [[to - 60_000, 10, 0.1, 5], [to, 11, 0.1, 6]]);
  assert.ok(store.all().every((x) => (x.sol ?? []).every((pt) => pt[0] <= to)));
  // Points at or before the end, and a record with none, stay as they are.
  const same = { sol: [[to - 1, 2], [to, 3]] };
  assert.equal(clampToEnd(same, to).sol, same.sol);
  assert.deepEqual(clampToEnd({ pool: 'x' }, to), { pool: 'x' });
});

test('ReplayStore migrates records left as v1, as Store does on load', () => {
  // The snapshot was built without migrate: MOTES and ACR are v1 records as written.
  const snap = snapshotFromDir(FIXTURE, { now: NOW });
  assert.equal(find(snap, MOTES).ruleVersion, undefined);
  const store = new ReplayStore(snap);
  const ctx = { firstScanAt: firstScanAt(snap.pools) };
  for (const pool of [MOTES, ACR]) assert.deepEqual(store.get(pool), migrateV1(find(snap, pool), ctx));
  assert.equal(store.get(MOTES).ruleVersion, 1);
  assert.notEqual(store.get(MOTES).status, 'drained');
  assert.equal(store.get(KUMA), find(snap, KUMA)); // v2 records are served as recorded
  assert.deepEqual(store.unmigrated, []);
});

test('the snapshot keeps the watch start and its gaps, and nothing else of state.json', () => {
  const snap = snapshotFromDir(FIXTURE, { now: NOW });
  const state = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'state.json'), 'utf8'));
  assert.deepEqual(Object.keys(snap.state), ['watchSince', 'gaps']);
  assert.equal(snap.state.watchSince, Number.isFinite(state.watchSince) ? state.watchSince : null);
  assert.deepEqual(snap.state.gaps, (state.gaps || []).map(({ from, to, why }) => ({ from, to, why })));
  assert.deepEqual(new ReplayStore(snap).state, snap.state);
});

test('the gzip bytes are the same on every platform', () => {
  const snap = snapshotFromDir(FIXTURE, { now: NOW });
  const gz = encodeSnapshot(snap);
  assert.equal(gz[9], 255);
  assert.deepEqual(encodeSnapshot(snap), gz);
});

test('after blockNetwork no call goes out, and restore puts the originals back', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  const stub = async () => {
    calls++;
    return new Response('{}');
  };
  globalThis.fetch = stub;
  const originals = [http.get, http.request, https.get, https.request, net.connect];
  try {
    const restore = blockNetwork();
    try {
      await assert.rejects(fetch('https://api.mainnet-beta.solana.com'), /replay: no network/);
      await assert.rejects(globalThis.fetch('http://127.0.0.1:3998/api/v3/ping'), /replay: no network/);
      assert.throws(() => http.get('http://127.0.0.1:3998/api/v3/ping'), /replay: no network/);
      assert.throws(() => https.request('https://api.mainnet-beta.solana.com'), /replay: no network/);
      assert.throws(() => namedRequest('http://127.0.0.1:3998/'), /replay: no network/);
      assert.throws(() => net.connect(443, 'api.mainnet-beta.solana.com'), /replay: no network/);
      if (typeof globalThis.WebSocket === 'function') {
        assert.throws(() => new globalThis.WebSocket('wss://api.mainnet-beta.solana.com'), /replay: no network/);
      }
      assert.equal(calls, 0);
    } finally {
      restore();
    }
    assert.equal(globalThis.fetch, stub);
    assert.deepEqual([http.get, http.request, https.get, https.request, net.connect], originals);
    assert.equal(namedRequest, http.request);
    await fetch('https://api.mainnet-beta.solana.com');
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

const replayDir = path.join(here, '..', 'replay');
const committed = fs.existsSync(replayDir) ? fs.readdirSync(replayDir).filter((f) => f.endsWith('.json.gz')) : [];

test('after blockNetwork UDP, DNS names, child processes and workers fail too, and each attempt is counted', async () => {
  const before = blockedCalls().attempts;
  const restore = blockNetwork();
  try {
    assert.throws(() => dgram.createSocket('udp4'), /replay: no network/);
    assert.throws(() => dns.lookup('api.mainnet-beta.solana.com', () => {}), /replay: no network/);
    assert.throws(() => dns.resolve4('api.mainnet-beta.solana.com', () => {}), /replay: no network/);
    assert.throws(() => dns.promises.lookup('api.mainnet-beta.solana.com'), /replay: no network/);
    assert.throws(() => spawn('curl', ['https://api.mainnet-beta.solana.com']), /replay: no network/);
    assert.throws(() => new Worker('process.exit(0)', { eval: true }), /replay: no network/);
    // An IP literal is answered without a query, so a server can still listen on 127.0.0.1.
    const ip = await new Promise((resolve, reject) => dns.lookup('127.0.0.1', (e, a) => (e ? reject(e) : resolve(a))));
    assert.equal(ip, '127.0.0.1');
    await assert.rejects(fetch('https://api.mainnet-beta.solana.com'), /replay: no network/);
    const after = blockedCalls();
    assert.equal(after.attempts - before, 7);
    assert.equal(after.last, 'fetch');
  } finally {
    restore();
  }
  dgram.createSocket('udp4').close(); // put back
});

test('committed replay snapshots are under 5 MB', { skip: committed.length ? false : 'no snapshot in replay/ yet' }, () => {
  for (const f of committed) {
    const size = fs.statSync(path.join(replayDir, f)).size;
    assert.ok(size <= SNAPSHOT_MAX_BYTES, `${f} is ${(size / 1e6).toFixed(2)} MB, over 5 MB`);
    assert.equal(loadSnapshot(path.join(replayDir, f)).meta.version, 1);
  }
});

test('committed replay snapshots: no chart point after the recording\'s end once loaded', { skip: committed.length ? false : 'no snapshot in replay/ yet' }, () => {
  for (const f of committed) {
    const snap = loadSnapshot(path.join(replayDir, f));
    const store = new ReplayStore(snap);
    for (const p of store.all()) {
      for (const k of ['sol', 'series']) assert.ok((p[k] ?? []).every((pt) => pt[0] <= snap.meta.to), `${f} ${p.pool} ${k}`);
    }
  }
});

// 2,000 pools shaped like the v2 fixture record, with 2,000 events; points(i) is the number of SOL points of pool i.
// Addresses and SOL values are generated (a seeded random walk), so gzip cannot shrink them by repetition.
function generatedStore(points) {
  let seed = 6;
  const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const address = (n = 44) => Array.from({ length: n }, () => B58[Math.floor(rand() * 58)]).join('');
  const base = raw(KUMA);
  function pool(i) {
    const t0 = base.flaggedAt + i * 240_000;
    const creator = address();
    const sigs = [address(88), address(88), address(88)];
    let v = 200 + rand() * 800;
    const sol = Array.from({ length: points(i) }, (_, k) => {
      v = Math.max(0, v * (1 + (rand() - 0.48) * 0.02));
      return [t0 + k * 10_000 + Math.floor(rand() * 900), Math.round(v * 1e9) / 1e9];
    });
    const liq = sigs.map((sig, k) => ({ ...base.liq[0], sig, at: t0 + k * 600_000, seenAt: t0 + k * 600_000 + 5000, signers: [creator], feePayer: creator }));
    const chain = { ...base.chain, creator, lpMint: address(), solVault: address(), lastSig: sigs[2] };
    return { ...base, pool: address(), baseMint: address(), flaggedAt: t0, chain, sol, liq, pull: { ...base.pull, sig: sigs[2], at: sol.at(-1)[0], signers: [creator], feePayer: creator } };
  }
  const pools = Array.from({ length: 2000 }, (_, i) => pool(i));
  const events = pools.map((p) => ({ type: 'pull', t: p.pull.seenAt, pool: p.pool, symbol: p.symbol, sig: p.pull.sig, at: p.pull.at, signers: p.pull.signers, byCreator: true, solOut: p.pull.solOut, lpShare: 1, shape: 'withdraw' }));
  return { pools, events };
}

// A size model for the end of the hackathon: 500 pools followed for 48 h (1,500 SOL points each) and 1,500
// pulled within the hour (100 points).
test('a snapshot of 2,000 followed pools stays under 5 MB', () => {
  const { pools, events } = generatedStore((i) => (i < 500 ? 1500 : 100));
  const snap = buildSnapshot({ pools, events }, { now: NOW + 30 * 86_400_000 });
  assert.ok(snap.pools.every((p) => p.sol.length <= 300));
  const size = encodeSnapshot(snap).length;
  assert.ok(size <= SNAPSHOT_MAX_BYTES, `${(size / 1e6).toFixed(2)} MB, over 5 MB`);
});

// The worst case for size: every pool keeps the most SOL points the cut leaves (the watch writes up to 1,500).
// At 300 points a pool this store is 5.18 MB, so fitSnapshot (what scripts/snapshot.mjs runs) steps down.
test('a store of 2,000 pools that all keep 300 SOL points fits under 5 MB', () => {
  const store = generatedStore(() => 300);
  const { snap, bytes, maxPoints } = fitSnapshot((n) => buildSnapshot(store, { now: NOW + 30 * 86_400_000, maxPoints: n }));
  assert.ok(bytes <= SNAPSHOT_MAX_BYTES, `${(bytes / 1e6).toFixed(2)} MB, over 5 MB`);
  assert.equal(maxPoints, 200);
  assert.ok(snap.pools.every((p) => p.sol.length <= 200));

  // When nothing fits it says so at each step and returns the smallest.
  const tried = [];
  const warnings = [];
  const none = fitSnapshot((n) => (tried.push(n), snapshotFromDir(FIXTURE, { now: NOW, maxPoints: n })), { maxBytes: 1, warn: (m) => warnings.push(m) });
  assert.deepEqual(tried, [300, 200, 120, 60]);
  assert.equal(none.maxPoints, 60);
  assert.equal(none.bytes, encodeSnapshot(none.snap).length);
  assert.equal(warnings.length, 4);
});

test('after blockNetwork a connect function taken before it cannot open a socket', () => {
  // Node 22 before its proxy support kept net.createConnection in http.Agent from load time, and any module can
  // keep a reference the same way. A recorder stands in for the socket's connect, so nothing leaves the process.
  const realConnect = net.Socket.prototype.connect;
  let opened = 0;
  net.Socket.prototype.connect = function recorder() {
    opened++;
    return this;
  };
  const early = net.createConnection;
  try {
    const restore = blockNetwork();
    try {
      assert.throws(() => early({ host: '127.0.0.1', port: 3998 }), /replay: no network/);
      assert.throws(() => new net.Socket().connect(443, 'api.mainnet-beta.solana.com'), /replay: no network/);
    } finally {
      restore();
    }
    assert.equal(opened, 0);
    assert.equal(net.Socket.prototype.connect.name, 'recorder');
  } finally {
    net.Socket.prototype.connect = realConnect;
  }
});

test('a record left as v1 keeps no Coingecko liquidity-event values in drain', () => {
  // drain.usd is the API's volume_in_usd and drain.wallet its tx_from_address (a fee payer in some pulls).
  // migrateV1 reads only drain.at and drain.tx; drain.how says how v1 decided it.
  const motes = find(snapshotFromDir(FIXTURE, { now: NOW }), MOTES);
  const { at, tx, how } = raw(MOTES).drain;
  assert.deepEqual(motes.drain, { at, tx, how });
});

test('the snapshot keeps the trade counts the check reads from last', () => {
  // Bill Gates (9g86…), a recorded pool, with last as a tracker writes it from the pools/multi reply of
  // 2026-12-06T14:31:07.727Z (test/fixtures/check/cg.json, BG_pool_multi): volume_usd and transactions.h24.
  const bg = {
    pool: '9g86ugFr5WvqxVjavzey9g2acEeMzbgtFH7PUXcCuSp1', symbol: 'Bill Gates', baseMint: '41vBvTXYj6k4nUEZNWv6KEQiDo1J6GjJ2D6Yq3BiVYVR',
    createdAt: 1796565048000, flaggedAt: 1796565544953, ruleVersion: 1, status: 'trading',
    last: {
      at: Date.parse('2026-12-06T14:31:07.727Z'), reserveUsd: 114452.0712, volH1: 2811935.23267965, volH24: 2811935.23267965,
      buys24h: 4535, sells24h: 2588, buyers24h: 1955, sellers24h: 15, traders24h: 1956,
    },
  };
  const [p] = buildSnapshot({ pools: [bg] }, { now: Date.parse('2026-12-06T14:35:00Z') }).pools;
  assert.deepEqual(p.last, bg.last);
});

test('the fixture snapshot written to disk is under 5 MB', () => {
  withTempDir((dir) => {
    const { bytes } = writeSnapshot(snapshotFromDir(FIXTURE, { now: NOW }), path.join(dir, 'record.json.gz'));
    assert.ok(bytes <= SNAPSHOT_MAX_BYTES);
  });
});
