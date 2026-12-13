// Replay: one gzipped snapshot of the record, served with no key and no network.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ATTRIBUTION } from './flags.js';
import { firstScanAt, migrateLpBurned, migrateV1, migrateV2 } from './migrate.js';

export { blockNetwork, blockedCalls } from './offline.js';

export const SNAPSHOT_VERSION = 1;
export const SNAPSHOT_MAX_BYTES = 5_000_000;
const MAX_POINTS = 300;
const MAX_EVENTS = 2000;
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// What the board, check, record and pool pages read, and nothing else: no raw API payloads,
// no paper fields, no v1 owner or events.
const POOL_KEYS = ['pool', 'name', 'symbol', 'baseMint', 'createdAt', 'flaggedAt', 'reasons', 'ruleVersion', 'walletMade', 'lpBurned', 'coldStart', 'seenEmpty', 'status', 'emptiedAt', 'stoppedAt', 'lastTradeAt', 'changedAt'];
const NESTED = {
  atFlag: ['turnoverDay', 'turnoverLastHour', 'buyers', 'sellers', 'tradesPerWallet', 'reserveUsd', 'liquidityUsd', 'solSideUsd', 'ageHours'],
  rates: ['lpBps', 'protocolBps', 'creatorBps', 'tier'],
  volume: ['lifeUsd', 'exact'],
  last: ['at', 'reserveUsd', 'liquidityUsd', 'solSideUsd', 'solOnChain', 'quotePriceUsd', 'volH1', 'volH24', 'buys24h', 'sells24h', 'buyers24h', 'sellers24h', 'traders24h', 'apiStale'],
  chain: ['creator', 'canonical', 'lpMint', 'solVault', 'solIsBase', 'coinCreator', 'lpSupplyAtFlag', 'lpSupplyNow', 'solAtFlag', 'peakSol', 'solNow', 'solAt', 'lastSig', 'historyFrom', 'otherTxs', 'lpUnsettled'],
};
const LIQ_KEYS = ['sig', 'at', 'seenAt', 'kind', 'signers', 'feePayer', 'byCreator', 'lpDelta', 'lpShare', 'solBefore', 'solAfter', 'solOut', 'sellInTx', 'withdraw', 'create', 'lpBurnt'];
const PULL_KEYS = ['at', 'seenAt', 'sig', 'signers', 'feePayer', 'byCreator', 'solOut', 'shape', 'source'];
const FOLLOW_UP_KEYS = ['sig', 'at', 'solOut'];
// A record that was not migrated keeps what migrateV1 reads, so the snapshot can still be migrated. Its drain
// loses usd and wallet (the API's volume_in_usd and tx_from_address) and the byCreator v1 took from them.
const V1_KEYS = ['seenDrained', 'solSeenAt'];
const V1_CHAIN_KEYS = ['lpSupply', 'sol', 'lpSupplyAfter', 'solAfter'];
const V1_DRAIN_KEYS = ['at', 'tx', 'how'];
const CREATOR_KEYS = ['made', 'withdrawn', 'open', 'burned', 'unclear', 'unclearPools', 'withdrawnPools', 'readAt', 'withdrewBeforeUntil'];
const GAP_KEYS = ['from', 'to', 'why'];
const EVENT_KEYS = ['type', 't', 'seenAt', 'pool', 'symbol', 'sig', 'at', 'signers', 'byCreator', 'solOut', 'lpShare', 'shape', 'reasons'];

const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

const pickOrNull = (x, keys) => (isObject(x) ? pick(x, keys) : x === null ? null : undefined);

// Chart points: times to the second, SOL to 0.001 and prices to 6 digits. Enough for a chart, and smaller.
// SOL under 0.0005 that is not 0 keeps 2 digits, so a pool with a few lamports left never reads as 0 SOL.
const second = (t) => Math.round(t / 1000) * 1000;
const fixed = (x, digits) => (Number.isFinite(x) ? Number(x.toFixed(digits)) : x);
const precise = (x, digits) => (Number.isFinite(x) && x !== 0 ? Number(x.toPrecision(digits)) : x);
const solPoint = ([t, sol]) => [second(t), sol > 0 && sol < 0.0005 ? precise(sol, 2) : fixed(sol, 3)];
const seriesPoint = ([t, usd, price, vol]) => [second(t), usd, precise(price, 6), vol];

// At most max points: the first, the last, the peak, the points on each side of each mark
// (the pull and removes), and evenly spaced points between them.
export function thin(points, max, marks = []) {
  const pts = (Array.isArray(points) ? points : []).filter((x) => Array.isArray(x) && Number.isFinite(x[0]));
  if (pts.length <= max) return pts;
  const keep = new Set([0, pts.length - 1]);
  let peak = 0;
  pts.forEach((x, i) => {
    if (x[1] > pts[peak][1]) peak = i;
  });
  keep.add(peak);
  for (const m of marks) {
    if (keep.size >= max / 2) break;
    if (!Number.isFinite(m)) continue;
    const i = pts.findIndex((x) => x[0] >= m);
    if (i > 0) keep.add(i - 1);
    if (i >= 0) keep.add(i);
  }
  const rest = [];
  for (let i = 0; i < pts.length; i++) if (!keep.has(i)) rest.push(i);
  const room = max - keep.size;
  for (let k = 0; k < room; k++) keep.add(rest[Math.floor(((k + 0.5) * rest.length) / room)]);
  return [...keep].sort((a, b) => a - b).map((i) => pts[i]);
}

function slimPool(p, maxPoints) {
  const out = pick(p, POOL_KEYS);
  for (const [k, keys] of Object.entries(NESTED)) {
    const v = pickOrNull(p[k], keys);
    if (v !== undefined) out[k] = v;
  }
  if (Array.isArray(p.liq)) out.liq = p.liq.filter(isObject).map((l) => pick(l, LIQ_KEYS));
  const pull = pickOrNull(p.pull, PULL_KEYS);
  if (pull) pull.followUps = (Array.isArray(p.pull.followUps) ? p.pull.followUps : []).filter(isObject).map((f) => pick(f, FOLLOW_UP_KEYS));
  if (pull !== undefined) out.pull = pull;
  const marks = [p.pull?.at ?? p.drain?.at, ...(Array.isArray(p.liq) ? p.liq : []).filter((l) => l?.kind === 'remove').map((l) => l.at)];
  if (Array.isArray(p.sol)) out.sol = thin(p.sol, maxPoints, marks).map(solPoint);
  // v2 pools chart SOL from p.sol; only pools recorded before v2 need the 5-minute USD series.
  if (!(out.sol?.length >= 2) && Array.isArray(p.series)) out.series = thin(p.series, maxPoints, marks).map(seriesPoint);
  if (p.ruleVersion === undefined) {
    Object.assign(out, pick(p, V1_KEYS));
    const drain = pickOrNull(p.drain, V1_DRAIN_KEYS);
    if (drain !== undefined) out.drain = drain;
    if (isObject(out.chain)) Object.assign(out.chain, pick(p.chain, V1_CHAIN_KEYS));
  }
  return out;
}

function readJson(file, warn) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    warn(`skipped ${path.basename(file)}: ${e.message}`);
    return null;
  }
}

function readLines(file, warn) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  let bad = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      bad++;
    }
  }
  if (bad) warn(`${path.basename(file)}: skipped ${bad} unreadable lines`);
  return out;
}

function readPools(dir, warn) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const p = readJson(path.join(dir, f), warn);
    if (p) out.push(p);
  }
  return out;
}

function migrated(raw, all, migrate, warn) {
  try {
    return migrate(raw, all) ?? raw;
  } catch (e) {
    warn(`migrateV1 failed for ${raw?.pool}: ${e.message}. Kept as recorded.`);
    return raw;
  }
}

// The new-pool logger writes a {type: 'pool'} row per new pool and {type: 'lp'} rows that read
// lp_supply again. A row without a type is a pool row if it has a mint or createdAt.
const isPoolRow = (row) => (row.type === undefined ? row.mint !== undefined || row.createdAt !== undefined : row.type === 'pool');

function newPoolDays(dir, warn) {
  if (!fs.existsSync(dir)) return [];
  const logged = new Set();
  const days = [];
  for (const f of fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort()) {
    const day = { day: f.slice(0, 10), pools: 0, walletMade: 0, rereads: 0 };
    for (const row of readLines(path.join(dir, f), warn)) {
      if (!isObject(row) || !ADDRESS.test(row.pool)) continue;
      if (!isPoolRow(row)) {
        day.rereads++;
      } else if (!logged.has(row.pool)) {
        logged.add(row.pool);
        day.pools++;
        if (row.walletMade === true) day.walletMade++;
      }
    }
    days.push(day);
  }
  return days;
}

function slimCreators(all, wallets) {
  const out = {};
  if (!isObject(all)) return out;
  for (const w of [...wallets].sort()) if (Object.hasOwn(all, w) && isObject(all[w])) out[w] = pick(all[w], CREATOR_KEYS);
  return out;
}

const lastTime = (points) => (Array.isArray(points) ? points.at(-1)?.[0] : null);

// from: the first flag. to: the last time anything was recorded, never after now.
function span(pools, events, state, now) {
  let from = null;
  let to = null;
  const seen = (t) => {
    if (Number.isFinite(t) && t <= now && (to === null || t > to)) to = t;
  };
  for (const p of pools) {
    if (Number.isFinite(p.flaggedAt) && (from === null || p.flaggedAt < from)) from = p.flaggedAt;
    [p.flaggedAt, p.last?.at, p.chain?.solAt, lastTime(p.sol), lastTime(p.series), p.pull?.seenAt, p.pull?.at, p.emptiedAt, p.stoppedAt, p.lastTradeAt].forEach(seen);
  }
  for (const e of events) seen(e.t);
  seen(state?.lastScanAt);
  return { from, to: to ?? now };
}

// What /api/record shows of the watch: since when it ran, and its gaps.
function slimState(state) {
  const gaps = (Array.isArray(state?.gaps) ? state.gaps : []).filter((g) => isObject(g) && Number.isFinite(g.from) && Number.isFinite(g.to)).map((g) => pick(g, GAP_KEYS));
  return { watchSince: Number.isFinite(state?.watchSince) ? state.watchSince : null, gaps };
}

// The snapshot of a data folder's contents. migrate(record, allRecords) runs on each pool record first.
export function buildSnapshot(
  { pools: raws = [], creators = null, events = [], newpoolDays = [], state = null },
  { now = Date.now(), migrate = null, maxPoints = MAX_POINTS, maxEvents = MAX_EVENTS, warn = () => {} } = {},
) {
  const full = [];
  for (const raw of raws) {
    const p = migrate ? migrated(raw, raws, migrate, warn) : raw;
    if (isObject(p) && ADDRESS.test(p.pool)) full.push(p);
  }
  const pools = full.map((p) => slimPool(p, maxPoints));
  pools.sort((a, b) => (a.flaggedAt ?? 0) - (b.flaggedAt ?? 0) || (a.pool < b.pool ? -1 : 1));
  const kept = events.filter((e) => isObject(e) && typeof e.type === 'string').slice(-maxEvents).map((e) => pick(e, EVENT_KEYS));
  const wallets = new Set(pools.map((p) => p.chain?.creator).filter(Boolean));
  return {
    attribution: { ...ATTRIBUTION },
    meta: { ...span(full, kept, state, now), exportedAt: now, version: SNAPSHOT_VERSION },
    pools,
    creators: slimCreators(creators, wallets),
    events: kept,
    newpools: { days: newpoolDays },
    state: slimState(state),
  };
}

export function snapshotFromDir(dir, opts = {}) {
  const warn = opts.warn || (() => {});
  return buildSnapshot(
    {
      pools: readPools(path.join(dir, 'pools'), warn),
      creators: readJson(path.join(dir, 'creators.json'), warn),
      events: readLines(path.join(dir, 'events.jsonl'), warn),
      newpoolDays: newPoolDays(path.join(dir, 'newpools'), warn),
      state: readJson(path.join(dir, 'state.json'), warn),
    },
    opts,
  );
}

// The gzip header's OS byte (9) is set by the platform: 255 ('unknown') gives the same bytes on a Mac and on Linux.
export function encodeSnapshot(obj) {
  const gz = zlib.gzipSync(JSON.stringify(obj), { level: 9 });
  gz[9] = 255;
  return gz;
}

// build(maxPoints) at 300 SOL points a pool, then fewer until the gzipped snapshot is under maxBytes.
// Returns the first that fits, or the smallest if none does.
export function fitSnapshot(build, { maxBytes = SNAPSHOT_MAX_BYTES, steps = [MAX_POINTS, 200, 120, 60], warn = () => {} } = {}) {
  let out = null;
  for (const maxPoints of steps) {
    const snap = build(maxPoints);
    out = { snap, bytes: encodeSnapshot(snap).length, maxPoints };
    if (out.bytes <= maxBytes) break;
    warn(`${(out.bytes / 1e6).toFixed(2)} MB with ${maxPoints} points a pool is over the ${maxBytes / 1e6} MB cap.`);
  }
  return out;
}

export function writeSnapshot(obj, file) {
  const gz = encodeSnapshot(obj);
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, gz);
  fs.renameSync(tmp, file);
  return { file, bytes: gz.length };
}

export function loadSnapshot(file) {
  const buf = fs.readFileSync(file);
  const text = (buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf).toString('utf8');
  const snap = JSON.parse(text);
  const v = snap?.meta?.version;
  if (v !== SNAPSHOT_VERSION) throw new Error(`replay: unknown snapshot version ${JSON.stringify(v)} (this server reads version ${SNAPSHOT_VERSION})`);
  if (!Number.isFinite(snap.meta.to)) throw new Error('replay: the snapshot has no end time (meta.to)');
  if (!Array.isArray(snap.pools)) throw new Error('replay: snapshot has no pools');
  const bad = snap.pools.findIndex((p) => !isObject(p) || !ADDRESS.test(p.pool));
  if (bad !== -1) throw new Error(`replay: pool ${bad} is not a pool record`);
  if (snap.creators !== undefined && !isObject(snap.creators)) throw new Error('replay: creators is not an object of wallets');
  return snap;
}

// Chart points are written to the second (solPoint, seriesPoint), so the last read can land up to half a
// second after the recording's end (meta.to): a chart would show a read after the end. Such a point is
// moved back to the end. Returns the record.
export function clampToEnd(p, to) {
  if (!Number.isFinite(to)) return p;
  for (const k of ['sol', 'series']) {
    const pts = p[k];
    if (Array.isArray(pts) && pts.some((x) => Array.isArray(x) && x[0] > to)) p[k] = pts.map((x) => (Array.isArray(x) && x[0] > to ? [to, ...x.slice(1)] : x));
  }
  return p;
}

// Read-only store over a snapshot, with the same reads as Store. Records left as v1 are migrated as
// Store migrates them on load, so replay counts what live counts. No chart point is after the end.
export class ReplayStore {
  constructor(snapshot) {
    this.meta = snapshot.meta;
    this.creators = isObject(snapshot.creators) ? snapshot.creators : {};
    this.events = snapshot.events || [];
    this.newpools = snapshot.newpools || { days: [] };
    this.state = snapshot.state || { watchSince: null, gaps: [] };
    const raw = snapshot.pools;
    const ctx = { firstScanAt: firstScanAt(raw) };
    this.unmigrated = [];
    // A v2 record gets the current pull before the flag (migrateV2), its changedAt as recorded. A wallet-made
    // record the rule before src/lpstate.js marked LP burned is shown with its LP history not read
    // (migrateLpBurned): a replay reads nothing to settle it.
    this.pools = new Map(raw.map((p) => [p.pool, clampToEnd(migrateLpBurned(p.ruleVersion === undefined ? this.migrate(p, ctx) : migrateV2(p)), this.meta.to)]));
  }

  // A record migrateV1 cannot read stays as recorded, and /healthz lists it.
  migrate(p, ctx) {
    try {
      return migrateV1(p, ctx);
    } catch {
      this.unmigrated.push(p.pool);
      return p;
    }
  }

  // A creator's counts as recorded, without a call: {made, withdrawn, open, readAt} or null.
  creator(wallet) {
    const e = Object.hasOwn(this.creators, wallet) ? this.creators[wallet] : null;
    if (!e) return null;
    // Entries saved before burned and unclear were counted have neither (src/creators.js).
    const unclearPools = Array.isArray(e.unclearPools) ? e.unclearPools.filter((a) => ADDRESS.test(a)) : [];
    return { made: e.made, withdrawn: e.withdrawn, open: e.open, burned: e.burned ?? 0, unclear: e.unclear ?? 0, unclearPools, readAt: e.readAt };
  }

  has(pool) { return this.pools.has(pool); }
  get(pool) { return this.pools.get(pool) || null; }
  all() { return [...this.pools.values()]; }

  save() {
    throw new Error('replay: the store is read-only');
  }
}
