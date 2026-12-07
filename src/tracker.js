// The tracker for one data folder: scans for flags, watches flagged pools on Solana every few seconds,
// re-checks them on the API and keeps state.json and events.jsonl. Each job has its own timer and
// never overlaps itself; a failed run is logged and the next one runs on time.
import fs from 'node:fs';
import path from 'node:path';
import { config as defaultConfig } from './config.js';
import { log as defaultLog } from './log.js';
import { api, BudgetError } from './cg.js';
import { rpc as defaultRpc, rpcStats as defaultRpcStats, readFeeConfig, readPool, solBalances, solVault, WSOL } from './solana.js';
import { poolRow, isSolPair, washReasons, turnover, walletPattern, solSideUsd, looksDrained, meetsFloors } from './signals.js';
import { feeRates, volumeStep, ownership, parseEvents, drainEvent } from './lp.js';
import { chunk } from './util.js';
import { watchKeys, decodeWatch, needsRead, emptiedCheck, applyLiquidity, readLiquidity, pullBeforeFlag } from './chain.js';
import { counted } from './record.js';
import { backfill, backfillLine, backfillTargets, followed, readWhole } from './backfill.js';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const OPEN = new Set(['trading', 'quiet']);
const NEW_PER_SCAN = 25; // cap on new pools adopted per scan
const QUIET_AFTER_MS = HOUR;
const LATE_SCAN_MS = 15 * MIN; // a scan this long after the previous one flags late (coldStart)
const GAP_MS = 60 * SEC; // the watch not running this long is a gap
const MAX_GAPS = 500;
const WATCH_CHUNK = 50; // pools per getMultipleAccounts (two keys each)
const API_CHUNK = 50; // pools per pools/multi call
const REBUILDS_AT_ONCE = 3; // histories read from creation at the same time; the rest wait for a later run
const TXS_PER_READ = 100; // transactions per liquidity read; the next read goes on from there
const SOL_MOVE = 0.005;
const SOL_EVERY_MS = 60 * SEC;
const SOL_MAX = 1500;
const EMPTY = 0.05;
const FALLBACK_FAILS = 3;
const LP_MOVE = 0.01;
const STALE_READS = 6; // reads that found no transaction for an LP change before the history is read again
const READ_RETRY_MS = 15 * SEC;
const READ_RETRY_MAX_MS = 5 * MIN;
const CREATOR_AFTER_PULL_MS = 10 * MIN;
const CREATOR_RETRY_MS = 10 * MIN;
const FLUSH_MS = MIN;
const SUMMARY_MS = 10 * MIN;
const STOP_WAIT_MS = 10 * SEC;
const FEES_EVERY_MS = 6 * HOUR;
const WARN_EVERY_MS = MIN;
const LOCKED_LP = 100;
const BACKFILL_RETRY_MS = 15 * MIN;
const BACKFILL_PASSES = 4; // the start-up pass and up to 3 more for pools whose read failed

const included = (res) => new Map((res?.included || []).map((i) => [i.id, i.attributes || {}]));
const finite = (x) => (Number.isFinite(x) ? x : null);
const NOT_READ = Object.freeze({ at: null, seenAt: null, sig: null, signers: null, feePayer: null, byCreator: null, solOut: null, shape: null, followUps: [], source: 'v1' });
// Withdrawn before its flag, and its history not read yet: the pull has no time.
const unreadWithdrawn = (p) => p.status === 'pulled' && p.seenEmpty && p.walletMade === true && p.chain?.lpMint
  && p.pull?.source !== 'chain' && p.pull?.at == null && p.pull?.seenAt == null && p.chain.historyFrom !== 'creation';

function liquidityUsd(row) {
  const c = row.composition;
  if (c && Number.isFinite(c.baseLiqUsd) && Number.isFinite(c.quoteLiqUsd)) return c.baseLiqUsd + c.quoteLiqUsd;
  return row.reserveUsd;
}

// Drops every second point of the oldest half, keeping the first point and points next to a
// liquidity transaction (the last before it and the first after it).
export function thinSol(points, liq = []) {
  const times = liq.map((e) => e?.at).filter(Number.isFinite);
  const nextToLiq = (i) => times.some((t) => (i > 0 && points[i - 1][0] < t && t <= points[i][0]) || (i + 1 < points.length && points[i][0] <= t && t < points[i + 1][0]));
  const half = Math.floor(points.length / 2);
  return points.filter((pt, i) => i === 0 || i >= half || i % 2 === 0 || nextToLiq(i));
}

// A SOL point when SOL moved 0.5% or more from the last point or 60 s passed. Returns true if added.
export function addSolPoint(p, t, sol) {
  const pts = (p.sol ||= []);
  const last = pts.at(-1);
  if (last) {
    const moved = last[1] > 0 ? Math.abs(sol - last[1]) / last[1] >= SOL_MOVE : sol !== last[1];
    if (!moved && t - last[0] < SOL_EVERY_MS) return false;
  }
  pts.push([t, sol]);
  if (pts.length > SOL_MAX) p.sol = thinSol(pts, p.liq || []);
  return true;
}

// What /api/flags shows of a pool's state: a change here stamps changedAt.
const stateKey = (p) => JSON.stringify([p.status, p.pull, p.emptiedAt, p.stoppedAt, p.liq?.length ?? 0, p.seenEmpty]);

function readState(file, log) {
  const empty = { lastScanAt: null, lastWatchAt: null, watchSince: null, gaps: [] };
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    const gaps = Array.isArray(s?.gaps) ? s.gaps.filter((g) => Number.isFinite(g?.from) && Number.isFinite(g?.to)) : [];
    return { found: true, state: { lastScanAt: finite(s?.lastScanAt), lastWatchAt: finite(s?.lastWatchAt), watchSince: finite(s?.watchSince), gaps } };
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('state.json unreadable, read as missing', e);
    return { found: false, state: empty };
  }
}

export class Tracker {
  constructor({
    store, creators = null, newPools = null, dataDir = store.root, cg = api, rpc = defaultRpc, rpcStats = defaultRpcStats,
    now = Date.now, log = defaultLog, config = defaultConfig, backfillOnStart = true, backfillRetryMs = BACKFILL_RETRY_MS,
  }) {
    Object.assign(this, { store, creators, newPools, dataDir, cg, rpc, rpcStats, now, log, config, backfillOnStart, backfillRetryMs });
    this.stateFile = path.join(dataDir, 'state.json');
    this.eventsFile = path.join(dataDir, 'events.jsonl');
    const { found, state } = readState(this.stateFile, log);
    this.stateFound = found;
    this.state = state;
    // A folder without state.json (v1): its previous scan is the newest flag or API check in it, taken
    // before this server's own checks move last.at.
    const times = store.all().flatMap((p) => [p.flaggedAt, p.last?.at]).filter(Number.isFinite);
    this.v1ScanAt = times.length ? Math.max(...times) : null;
    this.startedAt = null;
    this.stopped = false;
    this.timers = new Map();
    this.jobs = new Set();
    this.problems = {};
    this.warnedAt = {};
    this.feeConfig = null;
    this.feeConfigAt = -Infinity;
    // Per pool: the last good watch read, consecutive failed reads, liquidity read backoff and reads
    // that found no transaction for an LP change.
    this.reads = new Map();
    this.fails = new Map();
    this.backoff = new Map();
    this.stale = new Map();
    this.steady = new Map(); // pool -> {slot, lastSig}: the last watch read with the LP supply unchanged
    this.liqReads = new Map(); // pool -> {job, fromStart}: liquidity reads in progress
    this.creatorAsked = new Map();
    this.watchedThisRun = false;
    this.lastWatch = null;
    this.lastScan = null;
    this.lastTrack = null;
    this.backfillState = { pass: 0, queued: 0, done: 0, read: 0, changed: 0, failed: 0, partial: 0, running: false, startedAt: null, finishedAt: null, nextAt: null, report: null };
  }

  // timers: false starts nothing on a clock (tests call the jobs themselves).
  start({ timers = true } = {}) {
    this.startedAt = this.now();
    this.enqueueUnreadCreators();
    if (!timers) return;
    const c = this.config;
    this.every('watch', c.watchSeconds * SEC, () => this.watch());
    this.every('scan', c.scanMinutes * MIN, () => this.scan());
    this.every('track', c.trackMinutes * MIN, () => this.track(), 2 * SEC);
    if (this.newPools) this.every('newpools', c.newPoolsMinutes * MIN, () => this.newPools.poll(), 4 * SEC);
    this.every('flush', FLUSH_MS, () => this.flush(), FLUSH_MS);
    this.every('creators', MIN, () => this.creatorSweep(), MIN);
    if (this.creators) this.every('creator summary', SUMMARY_MS, () => this.creators.logSummary(), SUMMARY_MS);
    if (this.backfillOnStart) this.run('backfill', () => this.runBackfill());
  }

  // Chained timers: the next run starts everyMs after this one started, or at once if it ran longer.
  every(name, everyMs, fn, firstMs = 0) {
    const tick = async () => {
      if (this.stopped) return;
      const t0 = Date.now();
      await this.run(name, fn);
      if (this.stopped) return;
      this.timers.set(name, setTimeout(tick, Math.max(0, everyMs - (Date.now() - t0))));
    };
    this.timers.set(name, setTimeout(tick, firstMs));
  }

  async run(name, fn) {
    const job = (async () => {
      try {
        await fn();
        delete this.problems[name];
      } catch (e) {
        this.problems[name] = { at: this.now(), budget: e instanceof BudgetError };
        this.log.warn(`${name} failed`, e);
      }
    })();
    this.jobs.add(job);
    try {
      await job;
    } finally {
      this.jobs.delete(job);
    }
  }

  // Stop timers, wait up to 10 s for running jobs, then save changed pools, creators.json and state.json.
  async stop() {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    const waits = [...this.jobs, this.creators?.stop()].filter(Boolean);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, STOP_WAIT_MS, 'late'); });
    const how = await Promise.race([Promise.allSettled(waits).then(() => 'done'), late]);
    clearTimeout(timer);
    if (how === 'late') this.log.warn('stop: jobs still running after 10 s; saving what is done');
    const pools = this.store.flush();
    this.creators?.flush({ force: true });
    this.saveState();
    return { pools, waited: how };
  }

  flush() {
    this.store.flush();
    this.creators?.flush();
    this.saveState();
  }

  saveState() {
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.stateFile);
    } catch (e) {
      this.log.warn('state.json save failed', e);
    }
  }

  // One line per event seen live: t and seenAt are the server time it was seen, at the block (or flag) time.
  appendEvents(events) {
    if (!events.length) return;
    try {
      fs.appendFileSync(this.eventsFile, events.map((e) => JSON.stringify({ ...e, seenAt: e.t })).join('\n') + '\n');
    } catch (e) {
      this.log.warn('events.jsonl write failed', e);
    }
  }

  // At most one warning a minute per kind.
  warn(kind, ...args) {
    const t = this.now();
    if (t - (this.warnedAt[kind] ?? -Infinity) < WARN_EVERY_MS) return;
    this.warnedAt[kind] = t;
    this.log.warn(...args);
  }

  // ---- watch ----

  // One getMultipleAccounts per 50 followed pools: [LP mint, SOL vault] each, ahead of the liquidity
  // reads waiting in the lane. A read that calls for it starts a read of the LP mint's new transactions,
  // which runs on its own; a pull or emptied is saved at once, other changes by flush().
  async watch() {
    const t0 = Date.now();
    const start = this.now();
    const pools = this.store.all().filter((p) => followed(p, start) && p.chain?.lpMint && p.chain?.solVault);
    const run = { read: 0, failedCalls: 0, lpReads: 0, rebuilds: 0 };
    for (const part of chunk(pools, WATCH_CHUNK)) {
      let reads = null;
      let slot = null;
      try {
        const res = await this.rpc('getMultipleAccounts', [watchKeys(part), { encoding: 'jsonParsed', commitment: 'confirmed' }], { lane: 'watch', first: true });
        reads = decodeWatch(res?.value, part);
        slot = finite(res?.context?.slot);
      } catch (e) {
        run.failedCalls++;
        this.warn('watch', 'watch read failed', e);
      }
      const at = this.now();
      for (const p of part) {
        const read = reads?.get(p.pool);
        if (!read) {
          this.fails.set(p.pool, (this.fails.get(p.pool) ?? 0) + 1);
          continue;
        }
        this.fails.delete(p.pool);
        run.read++;
        this.onRead(p, read, at, run, slot);
      }
    }
    const end = this.now();
    this.lastWatch = { at: start, ms: Date.now() - t0, pools: pools.length, ...run, liqReadsRunning: this.liqReads.size };
    if (pools.length && !run.read) {
      this.problems.watch = { at: end, budget: false };
      return;
    }
    delete this.problems.watch;
    this.watchRan(end, Date.now() - t0);
  }

  // Gaps: the watch did not complete a read for more than 60 s, a restart included.
  watchRan(t, ms) {
    const s = this.state;
    if (s.lastWatchAt !== null && t - s.lastWatchAt > GAP_MS) {
      const why = !this.watchedThisRun ? 'restart' : ms > GAP_MS ? 'slow' : 'reads failed';
      s.gaps.push({ from: s.lastWatchAt, to: t, why });
      if (s.gaps.length > MAX_GAPS) s.gaps.splice(0, s.gaps.length - MAX_GAPS);
      this.log.warn(`watch gap: ${Math.round((t - s.lastWatchAt) / SEC)} s (${why})`);
    }
    s.lastWatchAt = t;
    s.watchSince ??= t;
    this.watchedThisRun = true;
  }

  // Per pool, in order: update the peak, needsRead, readLiquidity, applyLiquidity, emptiedCheck. While
  // a pool's liquidity read runs, its next reads only update SOL; the read finishes the steps. A read
  // that finds the LP supply unchanged keeps its slot: the next liquidity read skips what came before.
  onRead(p, read, at, run, slot = null) {
    const c = p.chain;
    const prev = this.reads.get(p.pool) ?? null;
    this.reads.set(p.pool, { ...read, t: at });
    const before = { key: stateKey(p), status: p.status };
    c.peakSol = Math.max(c.peakSol ?? 0, read.sol);
    c.solNow = read.sol;
    c.solAt = at;
    addSolPoint(p, at, read.sol);
    if (this.liqReads.has(p.pool)) {
      this.store.touch(p);
      return;
    }
    if (slot !== null && c.lastSig && read.lpSupply === c.lpSupplyNow) this.steady.set(p.pool, { slot, lastSig: c.lastSig });
    if (needsRead(p, read) && this.mayRead(p, at, run)) {
      run.lpReads++;
      this.startLiqRead(p, read, prev, before, at);
      return;
    }
    this.afterRead(p, read, prev, before, []);
  }

  startLiqRead(p, read, prev, before, at) {
    const fromStart = !p.chain.lastSig || !Number.isFinite(p.chain.lpSupplyNow);
    const job = (async () => {
      let events = [];
      try {
        const out = await this.readLiq(p, read);
        events = out.events;
        if (out.error) throw out.error;
        this.backoff.delete(p.pool);
      } catch (e) {
        const n = (this.backoff.get(p.pool)?.n ?? 0) + 1;
        this.backoff.set(p.pool, { n, until: at + Math.min(READ_RETRY_MAX_MS, READ_RETRY_MS * 2 ** (n - 1)) });
        this.warn(`liq ${p.pool}`, 'liquidity read failed', p.pool, e);
      }
      this.afterRead(p, read, prev, before, events);
    })().catch((e) => this.log.warn('liquidity read', p.pool, e)).finally(() => {
      this.liqReads.delete(p.pool);
      this.jobs.delete(job);
    });
    this.liqReads.set(p.pool, { job, fromStart });
    this.jobs.add(job);
  }

  // A pull or emptied (seen now or found in the history from before this start) is saved at once.
  afterRead(p, read, prev, before, events) {
    if (emptiedCheck(p, read, prev)) {
      p.status = 'emptied';
      p.emptiedAt = prev.t;
      events.push({ type: 'emptied', t: this.now(), pool: p.pool, symbol: p.symbol, at: p.emptiedAt });
      this.log.info(`emptied: ${p.symbol} ${p.pool}, ${read.sol} SOL left, LP unchanged`);
    }
    if (stateKey(p) !== before.key) p.changedAt = this.now();
    if (p.status !== before.status || events.some((e) => e.type === 'pull' || e.type === 'emptied')) this.saveNow(p);
    else this.store.touch(p);
    this.appendEvents(events);
  }

  // Waits for the liquidity reads in progress.
  async settle() {
    while (this.liqReads.size) await Promise.allSettled([...this.liqReads.values()].map((r) => r.job));
  }

  mayRead(p, at, run) {
    if (this.stopped || at < (this.backoff.get(p.pool)?.until ?? 0)) return false;
    const fromStart = !p.chain.lastSig || !Number.isFinite(p.chain.lpSupplyNow);
    if (!fromStart) return true;
    if ([...this.liqReads.values()].filter((r) => r.fromStart).length >= REBUILDS_AT_ONCE) return false;
    run.rebuilds++;
    return true;
  }

  saveNow(p) {
    try {
      this.store.save(p);
    } catch (e) {
      this.log.warn('pool save failed, kept for the next flush', p.pool, e);
    }
  }

  // The LP mint's new transactions, at most 100 at a time. Those from before this server started were
  // not seen live: they go in as history (no seenAt, no events.jsonl line). A rebuild from the pool's
  // creation runs on bg, so the 10 s read never waits behind it. Returns {events, error}: a failed call
  // keeps what was read before it.
  async readLiq(p, read) {
    const c = p.chain;
    const fromStart = !c.lastSig || !Number.isFinite(c.lpSupplyNow);
    const steady = this.steady.get(p.pool);
    const afterSlot = !fromStart && steady?.lastSig === c.lastSig ? steady.slot : null;
    const r = await readLiquidity(this.rpc, p, { lane: fromStart ? 'bg' : 'watch', afterSlot, maxTxs: TXS_PER_READ });
    if (!r.lastSig) return { events: [], error: r.error }; // no signature at all yet: nothing to place the supply on
    const seen = this.now();
    const fallbackSeen = p.pull?.source === 'v1' ? p.pull.seenAt : null;
    const old = r.entries.filter((e) => Number.isFinite(e.at) && e.at < this.startedAt);
    const fresh = r.entries.filter((e) => !(Number.isFinite(e.at) && e.at < this.startedAt));
    if (old.length) {
      const back = applyLiquidity(p, old, seen, { backfill: true }).events;
      if (back.length) this.log.info(`history: ${p.symbol} ${p.pool}: ${back.map((e) => e.type).join(', ')} from before this start`);
    }
    const { events } = applyLiquidity(p, fresh, seen, { lastSig: r.lastSig, lpSupply: r.lpSupply, fromStart: r.fromStart, done: r.done, other: r.other });
    // A pull the vault fallback saw first keeps that time when its transaction is read.
    if (Number.isFinite(fallbackSeen) && p.pull?.source === 'chain' && p.pull.seenAt === null && p.pull.at >= this.startedAt) p.pull.seenAt = fallbackSeen;
    for (const e of events) this.log.info(`${e.type}: ${p.symbol} ${p.pool} ${e.sig} at ${new Date(e.at).toISOString()}, ${e.solOut ?? '?'} SOL out, signed by the creator: ${e.byCreator}`);
    // The signature list can lag the account read for a moment; a mismatch that lasts after reads that
    // reached the newest transaction means the supply carried forward is off, so the history is read
    // again from the start.
    if (!r.done) return { events, error: r.error };
    const off = !r.entries.length && Number.isFinite(c.lpSupplyNow) && Math.abs(read.lpSupply - c.lpSupplyNow) >= Math.max(1, LP_MOVE * c.lpSupplyNow);
    const n = off ? (this.stale.get(p.pool) ?? 0) + 1 : 0;
    this.stale.set(p.pool, n);
    if (n >= STALE_READS) {
      this.log.warn(`LP supply of ${p.pool} does not match its history; reading it again from the start`);
      c.lastSig = null;
      c.lpSupplyNow = null;
      this.stale.delete(p.pool);
      this.steady.delete(p.pool);
    }
    return { events, error: null };
  }

  // ---- scan ----

  // The previous scan: state.json, or for a folder without one (v1) the newest flag or API check in it.
  previousScanAt() {
    return this.stateFound ? this.state.lastScanAt : this.v1ScanAt;
  }

  // Find pools with the wash pattern that are not in the record yet. Flags of a scan more than 15 min
  // after the previous one (or the first scan of an empty folder) are late: coldStart.
  async scan() {
    const t0 = Date.now();
    const now = this.now();
    const prev = this.previousScanAt();
    const coldStart = prev === null || now - prev > LATE_SCAN_MS;
    const c = this.config;
    const base = { networks: 'solana', dexes: 'pumpswap', reserve_in_usd_min: c.minReserveUsd, include: 'base_token,quote_token' };
    const rows = new Map();
    const add = (res) => {
      const inc = included(res);
      for (const x of res?.data || []) {
        const r = poolRow(x, inc);
        if (r.pool && !rows.has(r.pool)) rows.set(r.pool, r);
      }
      return res?.data?.length || 0;
    };
    // The busiest pools of the last few days, and the newest, so a wash pool can be caught in its first hour.
    for (let page = 1; page <= c.scanPages; page++) {
      const n = add(await this.cg.megafilter({ ...base, h24_volume_usd_min: c.minVolume24hUsd, pool_created_hour_max: c.maxAgeHours, sort: 'h24_volume_usd_desc', page }));
      if (n < 20) break;
    }
    add(await this.cg.megafilter({ ...base, h24_volume_usd_min: 30000, pool_created_hour_max: 2, sort: 'pool_created_at_desc' }));
    this.state.lastScanAt = now;
    this.stateFound = true;
    this.saveState();

    const fresh = [];
    for (const r of rows.values()) {
      // Megafilter filters on reserve and volume, but a row can miss them by the time it is read.
      if (!isSolPair(r) || this.store.has(r.pool) || !meetsFloors(r, now)) continue;
      const reasons = washReasons(r, now);
      if (reasons) fresh.push({ r, reasons });
    }
    fresh.sort((a, b) => (turnover(b.r, now).day ?? 0) - (turnover(a.r, now).day ?? 0));
    const adopt = fresh.slice(0, NEW_PER_SCAN);
    if (fresh.length > adopt.length) this.log.info(`scan: ${fresh.length - adopt.length} more wash pools left for the next scan`);

    // Per-side liquidity for the new ones.
    const comp = new Map();
    for (const part of chunk(adopt.map((x) => x.r.pool), API_CHUNK)) {
      const res = await this.cg.pools(part);
      const inc = included(res);
      for (const x of res?.data || []) {
        const r = poolRow(x, inc);
        comp.set(r.pool, r);
      }
    }
    let adopted = 0;
    for (const { r, reasons } of adopt) {
      if (this.stopped) break;
      try {
        await this.adopt(comp.get(r.pool) || r, reasons, now, coldStart);
        adopted++;
      } catch (e) {
        if (e instanceof BudgetError) throw e;
        this.log.warn('adopt failed', r.pool, e);
      }
    }
    this.lastScan = { at: now, ms: Date.now() - t0, candidates: rows.size, washPools: fresh.length, adopted, coldStart, previousAt: prev };
    this.log.info(`scan: ${rows.size} pools read, ${fresh.length} new wash pools, ${adopted} adopted${coldStart ? ' (late: coldStart)' : ''}`);
  }

  async loadFees() {
    if (this.now() - this.feeConfigAt < FEES_EVERY_MS) return;
    try {
      this.feeConfig = await readFeeConfig({ rpc: this.rpc, lane: 'bg' });
      this.feeConfigAt = this.now();
    } catch (e) {
      this.warn('fees', 'fee config read failed', e);
    }
  }

  // The newest LP-mint signature and its block time.
  async newestSig(lpMint, minContextSlot = null) {
    const opts = { limit: 1, commitment: 'confirmed' };
    if (Number.isFinite(minContextSlot)) opts.minContextSlot = minContextSlot;
    const s = (await this.rpc('getSignaturesForAddress', [lpMint, opts], { lane: 'bg' }))?.[0];
    return s?.signature ? { sig: s.signature, at: Number.isFinite(s.blockTime) ? s.blockTime * SEC : null } : null;
  }

  // The pool on Solana at the flag. The newest LP-mint signature is taken before and after the LP
  // supply read: lastSig and lpSupplyNow are kept only when they match (no transaction in between),
  // else both stay null and the first watch read rebuilds the history from the pool's creation.
  // newestAt: the block time of the newest LP-mint transaction seen.
  async readChain(pool) {
    let info;
    try {
      info = await readPool(pool, { rpc: this.rpc, lane: 'bg' });
    } catch (e) {
      this.log.warn('pool read failed', pool, e);
      return null;
    }
    if (!info) return null;
    const vault = solVault(info);
    const out = { info, vault, read: null, lastSig: null, lpSupplyNow: null, newestAt: null };
    if (!vault) return out;
    try {
      const before = await this.newestSig(info.lpMint);
      const res = await this.rpc('getMultipleAccounts', [[info.lpMint, vault], { encoding: 'jsonParsed', commitment: 'confirmed' }], { lane: 'bg' });
      out.read = decodeWatch(res?.value, [{ pool, chain: { lpMint: info.lpMint, solVault: vault } }]).get(pool) ?? null;
      const after = out.read && before ? await this.newestSig(info.lpMint, res?.context?.slot) : null;
      const times = [before?.at, after?.at].filter(Number.isFinite);
      out.newestAt = times.length ? Math.max(...times) : null;
      if (after && after.sig === before.sig) {
        out.lastSig = before.sig;
        out.lpSupplyNow = out.read.lpSupply;
      }
    } catch (e) {
      this.log.warn('LP supply read failed', pool, e);
    }
    return out;
  }

  // late: the LP mint moved after the flag, so this read does not show the pool at the flag. lastSig and
  // lpSupplyNow stay null: the first watch read rebuilds the history from creation, pull included.
  chainFields(ch, now, late = false) {
    const { info, vault, read } = ch;
    const sol = read ? read.sol : null;
    return {
      creator: info.creator,
      canonical: info.canonical,
      lpMint: info.lpMint,
      solVault: vault,
      solIsBase: info.baseMint === WSOL,
      coinCreator: info.coinCreator,
      lpSupplyAtFlag: late ? (info.canonical ? 0 : null) : read ? read.lpSupply : info.canonical ? 0 : Math.max(0, info.lpSupply - LOCKED_LP),
      lpSupplyNow: late ? null : ch.lpSupplyNow,
      solAtFlag: late ? null : sol,
      peakSol: sol,
      solNow: sol,
      solAt: read ? now : null,
      lastSig: late ? null : ch.lastSig,
    };
  }

  async adopt(r, reasons, flaggedAt, coldStart) {
    const ch = await this.readChain(r.pool);
    const now = this.now();
    const late = Number.isFinite(ch?.newestAt) && ch.newestAt >= flaggedAt;
    let events = [];
    try {
      events = parseEvents((await this.cg.liquidityEvents(r.pool))?.data);
    } catch (e) {
      if (e instanceof BudgetError) throw e;
      this.log.warn('liquidity events failed', r.pool, e);
    }
    const info = ch?.info ?? null;
    const sol = ch?.read ? ch.read.sol : null;
    const usd = r.quotePriceUsd > 0 ? r.quotePriceUsd : null;
    const chainSolUsd = sol !== null && usd && !late ? sol * usd : null;
    // LP mint supply 0: burned when the pool still counts its LP (lp_supply above the 100 locked units),
    // withdrawn when it does not. A pool withdrawn before the flag is a pull the record did not see.
    const mintSupply = late ? null : ch?.read?.lpSupply ?? null;
    const withdrawn = !!info && !info.canonical && mintSupply === 0 && info.lpSupply <= LOCKED_LP;
    const apiSol = solSideUsd(r);
    const liq = liquidityUsd(r);
    const turn = turnover(r, now);
    const w = walletPattern(r);
    const ageH = r.createdAt ? (now - r.createdAt) / HOUR : null;
    // reserve_in_usd can be stale after a pull, so half of it stands in for a SOL side never seen.
    const peakUsd = Math.max(apiSol ?? 0, chainSolUsd ?? 0, (r.reserveUsd ?? 0) / 2);
    const seenEmpty = withdrawn || (!late && (chainSolUsd !== null
      ? chainSolUsd < Math.max(100, peakUsd * EMPTY)
      : looksDrained(r, peakUsd) && !!drainEvent(events, Math.max(liq ?? 0, r.reserveUsd ?? 0))));
    const chain = info ? this.chainFields(ch, now, late) : null;
    const p = {
      pool: r.pool,
      name: r.name,
      symbol: r.symbol,
      baseMint: r.baseMint,
      image: r.image,
      createdAt: r.createdAt,
      flaggedAt,
      reasons,
      ruleVersion: 1,
      walletMade: info ? !info.canonical : null,
      lpBurned: info ? info.canonical || (mintSupply === 0 && info.lpSupply > LOCKED_LP) : false,
      coldStart,
      seenEmpty,
      atFlag: {
        turnoverDay: turn.day,
        turnoverLastHour: turn.lastHour,
        buyers: w.buyers,
        sellers: w.sellers,
        tradesPerWallet: w.tradesPerWallet,
        reserveUsd: r.reserveUsd,
        liquidityUsd: liq,
        solSideUsd: chainSolUsd ?? apiSol,
        ageHours: ageH,
      },
      chain,
      rates: feeRates(info, this.feeConfig, r.fdvUsd, r.quotePriceUsd),
      owner: ownership(events, info?.canonical ? null : info?.creator),
      ownerAt: now,
      events: events.slice(-20),
      sol: sol !== null ? [[now, sol]] : [],
      liq: [],
      pull: null,
      status: withdrawn ? 'pulled' : seenEmpty ? 'emptied' : (r.vol.h1 ?? 0) > 0 ? 'trading' : 'quiet',
      emptiedAt: null,
      stoppedAt: null,
      volume: { lifeUsd: r.vol.h24 ?? 0, exact: ageH !== null && ageH <= 24, h24: r.vol.h24, at: now },
      last: this.snapshot(r, now, chain),
      lastTradeAt: (r.vol.h1 ?? 0) > 0 ? now : now - HOUR,
      changedAt: null,
    };
    if (withdrawn) await this.readWithdrawn(p);
    p.changedAt = this.now(); // when it is saved, after the reads above: a since poll must not miss it
    this.saveNow(p);
    this.appendEvents([{ type: 'flag', t: now, pool: p.pool, symbol: p.symbol, at: flaggedAt, reasons }]);
    if (p.walletMade && chain?.creator) this.creators?.enqueue(chain.creator, { first: true });
    const why = withdrawn ? ` (withdrawn before the flag${p.pull.at ? ` at ${new Date(p.pull.at).toISOString()}` : ', not read yet'})` : seenEmpty ? ' (empty when first seen)' : '';
    this.log.info(`flagged ${p.symbol} ${p.pool}: ${p.status}${why}${coldStart ? ', late' : ''}${p.lpBurned ? ', LP burned' : ''}${late ? ', LP moved since the flag' : ''}`);
    return p;
  }

  // A pool withdrawn before its flag: its history from creation on bg, for the remove that took the LP
  // to 0. Until that read works the pull has no time; track() tries again. Returns true when read.
  async readWithdrawn(p) {
    let r = null;
    try {
      r = await readWhole(this.rpc, p);
    } catch (e) {
      this.warn(`withdrawn ${p.pool}`, 'history read failed', p.pool, e);
    }
    if (r) applyLiquidity(p, r.entries, this.now(), { ...r, backfill: true });
    const pull = r ? pullBeforeFlag(p) : null;
    p.pull = pull ?? { ...NOT_READ, followUps: [] };
    return !!pull;
  }

  snapshot(r, now, chain) {
    const usd = r.quotePriceUsd;
    const fresh = Number.isFinite(chain?.solNow) && now - (chain?.solAt ?? -Infinity) <= 2 * MIN;
    const chainUsd = fresh && usd > 0 ? chain.solNow * usd : null;
    return {
      at: now,
      reserveUsd: r.reserveUsd,
      liquidityUsd: liquidityUsd(r),
      solSideUsd: chainUsd ?? solSideUsd(r),
      solOnChain: chainUsd !== null,
      priceUsd: r.priceUsd,
      priceQuote: r.priceQuote,
      quotePriceUsd: r.quotePriceUsd,
      fdvUsd: r.fdvUsd,
      volH1: r.vol.h1,
      volH24: r.vol.h24,
      buys24h: r.tx.h24.buys,
      sells24h: r.tx.h24.sells,
      buyers24h: r.tx.h24.buyers,
      sellers24h: r.tx.h24.sellers,
      traders24h: r.tx.h24.traders,
    };
  }

  // ---- track ----

  // Every 5 min: the API for volume, trades and price of pools trading or quiet; their status; the
  // chain read again for a pool adopted without one; and the vault fallback (the v1 rule) for pools the
  // watch could not read 3 times in a row.
  async track() {
    const t0 = Date.now();
    const now = this.now();
    await this.loadFees();
    const live = this.store.all().filter((p) => OPEN.has(p.status));
    let failure = null;
    const rows = new Map();
    for (const part of chunk(live.map((p) => p.pool), API_CHUNK)) {
      try {
        const res = await this.cg.pools(part);
        const inc = included(res);
        for (const x of res?.data || []) {
          const r = poolRow(x, inc);
          if (r.pool) rows.set(r.pool, r);
        }
      } catch (e) {
        failure ??= e;
        if (e instanceof BudgetError) break;
      }
    }
    for (const p of live) {
      try {
        this.trackOne(p, rows.get(p.pool) ?? null, now);
      } catch (e) {
        failure ??= e;
      }
    }
    for (const p of live.filter((x) => !x.chain?.lpMint)) {
      if (this.stopped) break;
      await this.retryChain(p).catch((e) => this.log.warn('chain read failed', p.pool, e));
    }
    for (const p of this.store.all().filter(unreadWithdrawn)) {
      if (this.stopped) break;
      if (!(await this.readWithdrawn(p))) continue;
      p.changedAt = this.now();
      this.saveNow(p);
      this.log.info(`withdrawn before the flag: ${p.symbol} ${p.pool} at ${new Date(p.pull.at).toISOString()}`);
    }
    let fallback = 0;
    try {
      fallback = await this.fallback();
    } catch (e) {
      failure ??= e;
    }
    this.lastTrack = { at: now, ms: Date.now() - t0, pools: live.length, apiRows: rows.size, fallbackReads: fallback };
    if (failure) throw failure;
  }

  trackOne(p, r, now) {
    const before = stateKey(p);
    if (r) {
      if (!p.rates && p.chain && this.feeConfig) p.rates = feeRates(p.chain, this.feeConfig, r.fdvUsd, r.quotePriceUsd);
      const prev = { lifeUsd: p.volume?.lifeUsd ?? 0, exact: p.volume?.exact, h24: p.volume?.h24 ?? p.last?.volH24, at: p.volume?.at ?? p.last?.at ?? now };
      const { step, volume } = volumeStep(prev, r, p.createdAt ? now - p.createdAt : null, now);
      p.volume = volume;
      if (step > 0) p.lastTradeAt = now;
      p.last = this.snapshot(r, now, p.chain);
      if (p.status === 'quiet' && step > 0) p.status = 'trading';
      else if (p.status === 'trading' && now - (p.lastTradeAt ?? p.flaggedAt) > QUIET_AFTER_MS) p.status = 'quiet';
    } else if (p.last) {
      p.last = { ...p.last, at: now, apiStale: true };
    }
    if (OPEN.has(p.status) && now - p.flaggedAt > this.config.followHours * HOUR) {
      p.status = 'stopped';
      p.stoppedAt = now;
    }
    if (stateKey(p) !== before) p.changedAt = this.now();
    this.store.touch(p);
  }

  async retryChain(p) {
    const ch = await this.readChain(p.pool);
    if (!ch?.info) return;
    const now = this.now();
    const chain = this.chainFields(ch, now, Number.isFinite(ch.newestAt) && ch.newestAt >= p.flaggedAt);
    // Read after the flag: the supply at the flag is not known.
    p.chain = { ...chain, lpSupplyAtFlag: null, solAtFlag: null };
    p.walletMade = !ch.info.canonical;
    p.lpBurned = ch.info.canonical;
    p.changedAt = now;
    this.store.touch(p);
    if (p.walletMade) this.creators?.enqueue(ch.info.creator);
  }

  // The v1 vault rule, only for pools whose watch read failed 3 times in a row and that had no good
  // watch read in the last minute: SOL under 5% of the peak (and under $100) is a pull, or for a pool
  // with its LP burned, emptied. Not read on Solana, so the pull has no time, signers or signature.
  async fallback() {
    const now = this.now();
    const due = this.store.all().filter((p) => OPEN.has(p.status) && p.chain?.solVault
      && (this.fails.get(p.pool) ?? 0) >= FALLBACK_FAILS && !(now - (this.reads.get(p.pool)?.t ?? -Infinity) <= GAP_MS));
    if (!due.length) return 0;
    const balances = await solBalances(due.map((p) => p.chain.solVault), { rpc: this.rpc, lane: 'bg' });
    for (const p of due) {
      const sol = balances.get(p.chain.solVault);
      if (sol === undefined) continue;
      const usd = p.last?.quotePriceUsd;
      const floor = Math.max(EMPTY * (p.chain.peakSol ?? 0), usd > 0 ? 100 / usd : 0);
      p.chain.solNow = sol;
      p.chain.solAt = now;
      if (!(sol < floor)) {
        this.store.touch(p);
        continue;
      }
      let event;
      if (p.lpBurned) {
        p.status = 'emptied';
        p.emptiedAt = now;
        event = { type: 'emptied', t: now, pool: p.pool, symbol: p.symbol, at: now };
      } else {
        p.status = 'pulled';
        p.pull = { ...NOT_READ, seenAt: now, followUps: [] };
        event = { type: 'pull', t: now, pool: p.pool, symbol: p.symbol, at: null, signers: null, byCreator: null, solOut: null };
      }
      p.changedAt = this.now();
      this.saveNow(p);
      this.appendEvents([event]);
      this.log.info(`${event.type} (vault read, watch failing): ${p.symbol} ${p.pool}, ${sol} SOL left`);
    }
    return due.length;
  }

  // ---- creators ----

  // On start: creators of wallet-made flags that have no entry, newest flags first.
  enqueueUnreadCreators() {
    if (!this.creators) return 0;
    const pools = this.store.all().filter((p) => p.walletMade !== false && p.chain?.creator && !p.chain.canonical).sort((a, b) => b.flaggedAt - a.flaggedAt);
    let n = 0;
    for (const p of pools) if (!this.creators.get(p.chain.creator) && this.creators.enqueue(p.chain.creator)) n++;
    if (n) this.log.info(`creator history: ${n} creators queued`);
    return n;
  }

  // Every minute: the creator of each pull is read again 10 min after it, once.
  creatorSweep() {
    if (!this.creators) return;
    const now = this.now();
    for (const p of this.store.all()) {
      if (p.status !== 'pulled' || p.walletMade === false || !p.chain?.creator || p.chain.canonical) continue;
      const t = p.pull?.at ?? p.pull?.seenAt;
      if (!Number.isFinite(t) || now < t + CREATOR_AFTER_PULL_MS) continue;
      const w = p.chain.creator;
      if ((this.creators.get(w)?.readAt ?? -Infinity) >= t + CREATOR_AFTER_PULL_MS) continue;
      if (now - (this.creatorAsked.get(w) ?? -Infinity) < CREATOR_RETRY_MS) continue;
      if (this.creators.enqueue(w)) this.creatorAsked.set(w, now);
    }
  }

  // A creator read changed made or withdrawn: what /api/flags shows of each of its pools changed.
  creatorChanged(wallet) {
    const now = this.now();
    for (const p of this.store.all()) {
      if (p.chain?.creator !== wallet || p.chain.canonical) continue;
      p.changedAt = now;
      this.store.touch(p);
    }
  }

  // ---- backfill ----

  // The start-up pass, then up to 3 more 15 min apart while reads fail (429s at start-up). Each pass
  // takes the targets again, so it reads only pools still unread.
  async runBackfill() {
    const now = this.now();
    const targets = backfillTargets(this.store.all(), now);
    const b = this.backfillState;
    Object.assign(b, { pass: b.pass + 1, queued: targets.length, done: 0, read: 0, changed: 0, failed: 0, partial: 0, running: true, startedAt: now, finishedAt: null, nextAt: null });
    const retry = () => (b.pass < BACKFILL_PASSES ? `in ${Math.round(this.backfillRetryMs / MIN)} min` : 'on the next start');
    if (targets.length) this.log.info(`backfill${b.pass > 1 ? ` (pass ${b.pass})` : ''}: ${targets.length} pools to read from their creation`);
    try {
      b.report = await backfill({
        store: this.store,
        rpc: this.rpc,
        now: this.now,
        log: this.log,
        pools: targets,
        stop: () => this.stopped,
        onPool: (item) => {
          b.done++;
          if (item.outcome === 'failed') b.failed++;
          else if (item.outcome === 'partial') b.partial++;
          else b.read++;
          if (['changed', 'emptied', 'alreadyEmpty', 'pullFound'].includes(item.outcome)) b.changed++;
          if (b.done % 10 === 0 || b.done === b.queued) this.log.info(`backfill: ${b.done} of ${b.queued} pools, ${b.read} read, ${b.changed} changed, ${b.failed + b.partial} to retry ${retry()}`);
        },
      });
    } finally {
      b.running = false;
      b.finishedAt = this.now();
    }
    const r = b.report;
    if (!r || !targets.length) return;
    const left = r.stopped ? `, stopped with ${r.pools - r.read - r.failed - r.partial} not read` : '';
    this.log.info(`backfill ${r.stopped ? 'stopped' : 'done'}: ${r.read} read, ${r.confirmed} v1 pulls confirmed, ${r.changed} changed, ${r.emptied} emptied, ${r.alreadyEmpty} already empty, ${r.pullFound} pulls found; ${backfillLine(r)}; ${r.failed + r.partial} to retry${r.failed + r.partial ? ` ${retry()}` : ''}${left}`);
    if (r.failed + r.partial > 0 && b.pass < BACKFILL_PASSES && !this.stopped) {
      b.nextAt = this.now() + this.backfillRetryMs;
      this.timers.set('backfill', setTimeout(() => this.run('backfill', () => this.runBackfill()), this.backfillRetryMs));
    }
  }

  // ---- stats ----

  stats() {
    const pulls = this.store.all().filter((p) => counted(p) && p.status === 'pulled');
    const { report, ...backfillNow } = this.backfillState;
    return {
      startedAt: this.startedAt,
      watch: this.lastWatch && { ...this.lastWatch, everySeconds: this.config.watchSeconds },
      scan: this.lastScan,
      track: this.lastTrack,
      newPools: this.newPools?.stats() ?? null,
      creators: this.creators ? { ...this.creators.stats(), lastSummary: this.creators.lastSummary } : null,
      rpc: this.rpcStats?.() ?? null,
      backfill: {
        ...backfillNow, confirmed: report?.confirmed ?? null, emptied: report?.emptied ?? null, alreadyEmpty: report?.alreadyEmpty ?? null, pullFound: report?.pullFound ?? null,
        pullsRead: report?.chainPulls ?? null, byCreator: report?.byCreator ?? null, shapes: report?.shapes ?? null,
      },
      signers: { read: pulls.filter((p) => Array.isArray(p.pull?.signers)).length, pulls: pulls.length },
      lastWatchAt: this.state.lastWatchAt,
      watchSince: this.state.watchSince,
      lastScanAt: this.state.lastScanAt,
      gaps: this.state.gaps,
      problems: this.problems,
    };
  }
}
