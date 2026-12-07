// Creator history on Solana: every PumpSwap pool a wallet made, from one getProgramAccounts call.
import fs from 'node:fs';
import path from 'node:path';
import { log as defaultLog } from './log.js';
import { sleep as defaultSleep } from './util.js';
import { PUMP_AMM, b58encode, isAddress } from './solana.js';

const POOL_DISC = b58encode(Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]));
const LOCKED_LP = 100; // a pool keeps 100 LP units that were never minted; at 100 or less it is withdrawn
const HOUR = 3_600_000;

// Pools whose creator (offset 11) is the wallet. Only lp_supply (u64 at offset 203) comes back.
export function creatorPoolsParams(wallet) {
  return [PUMP_AMM, {
    encoding: 'base64',
    commitment: 'confirmed',
    dataSlice: { offset: 203, length: 8 },
    filters: [{ memcmp: { offset: 0, bytes: POOL_DISC } }, { memcmp: { offset: 11, bytes: wallet } }],
  }];
}

export function decodeCreatorPools(result) {
  if (!Array.isArray(result)) throw new Error('bad getProgramAccounts reply');
  const pools = result.map((a) => {
    const d = Buffer.from(a?.account?.data?.[0] ?? '', 'base64');
    if (typeof a?.pubkey !== 'string' || d.length !== 8) throw new Error('bad pool slice');
    return { pool: a.pubkey, lpSupply: Number(d.readBigUInt64LE(0)) };
  });
  const withdrawn = pools.filter((p) => p.lpSupply <= LOCKED_LP).length;
  return { made: pools.length, withdrawn, open: pools.length - withdrawn, pools };
}

const is429 = (e) => e?.status === 429 || /\b429\b/.test(String(e?.message ?? ''));
const view = (e) => ({ made: e.made, withdrawn: e.withdrawn, open: e.open, readAt: e.readAt });

// The creator rule, for the server and the skip list alike: the latest read, at any age, shows a
// withdrawn pool other than this one (poolWithdrawn: this pool is withdrawn and counted in the read).
export function creatorWithdrewBefore(entry, { poolWithdrawn = false } = {}) {
  if (!entry || !Number.isFinite(entry.withdrawn)) return false;
  return entry.withdrawn - (poolWithdrawn ? 1 : 0) > 0;
}

// withdrewBeforeUntil is kept as data only: an entry saved without it gets readAt + keepMs, like one of ours.
function entryOf(e, keepMs) {
  if (!e || ![e.made, e.withdrawn, e.readAt].every(Number.isFinite)) return null;
  const until = Number.isFinite(e.withdrewBeforeUntil) ? e.withdrewBeforeUntil : e.withdrawn > 0 ? e.readAt + keepMs : null;
  return { made: e.made, withdrawn: e.withdrawn, open: e.made - e.withdrawn, readAt: e.readAt, withdrewBeforeUntil: until };
}

// Keeps the times of the last hour and returns how many there are.
function lastHour(times, now) {
  while (times.length && times[0] <= now - HOUR) times.shift();
  return times.length;
}

function mark(times, now) {
  times.push(now);
  lastHour(times, now);
}

const freshWindow = (since, bgStarts = []) => ({ since, reads: { bg: 0, check: 0 }, http429: 0, failed: 0, bgStarts });

// Cached in creators.json, saved at most once a minute when changed and by flush({force}) on stop.
// Only wallets keep(wallet) accepts (the record's creators) are saved; other wallets, read for checks,
// stay in memory, the oldest dropped past passingMax. Background lookups take turns, one at a time and
// at least paceMs apart, a new flag's creator first; check lookups go straight to the check lane. The
// rpc does not retry here: a 429 is retried by the lookup, which knows the lane.
export class Creators {
  constructor({
    rpc, file = null, now = Date.now, sleep = defaultSleep, log = defaultLog, onChange = null, keep = () => true,
    paceMs = 3000, ttlMs = 600_000, keepWithdrawnMs = 86_400_000, retries = 3, retryMs = 2000, saveMs = 60_000,
    passingMax = 5000, checkQueueMax = 50,
  } = {}) {
    this.rpc = rpc;
    this.file = file;
    this.now = now;
    this.sleep = sleep;
    this.log = log;
    this.paceMs = paceMs;
    this.ttlMs = ttlMs;
    this.keepWithdrawnMs = keepWithdrawnMs;
    this.retries = retries;
    this.retryMs = retryMs;
    this.saveMs = saveMs;
    this.onChange = onChange;
    this.keep = keep;
    this.passingMax = passingMax;
    this.checkQueueMax = checkQueueMax;
    this.dirty = false;
    this.savedAt = -Infinity;
    this.stopped = false;
    this.drainDone = Promise.resolve();
    this.window = freshWindow(now());
    this.lastSummary = null;
    this.cache = new Map();
    this.passing = new Map(); // wallets outside the record, read for checks: in memory only
    this.queue = new Set();
    this.first = new Set(); // creators of new flags, read before the queue
    this.fromChecks = new Set(); // queued by checks that ran late
    this.inflight = new Map();
    this.bgTail = Promise.resolve();
    this.bgAt = -Infinity;
    this.calls = [];
    this.errors429 = [];
    this.draining = false;
    this.load();
  }

  load() {
    if (!this.file) return;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') this.log.warn('creators.json unreadable, starting empty', e);
      return;
    }
    for (const [wallet, e] of Object.entries(raw ?? {})) {
      const entry = entryOf(e, this.keepWithdrawnMs);
      if (entry && isAddress(wallet) && this.keep(wallet)) this.cache.set(wallet, entry);
    }
  }

  save() {
    if (!this.file) return false;
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.cache)));
      fs.renameSync(tmp, this.file);
      return true;
    } catch (e) {
      this.log.warn('could not save creators.json', e);
      return false;
    }
  }

  // Saves when changed and the last save is a minute old, or at once with force (on stop).
  flush({ force = false } = {}) {
    if (!this.dirty || !this.file) return false;
    if (!force && this.now() - this.savedAt < this.saveMs) return false;
    this.savedAt = this.now();
    if (!this.save()) return false;
    this.dirty = false;
    return true;
  }

  // The saved entries as a Map (not to be changed), for the routes: no copy per request.
  entries() {
    return this.cache;
  }

  // A plain object for the replay snapshot.
  snapshot() {
    const out = {};
    for (const [wallet, e] of this.cache) out[wallet] = { ...view(e), withdrewBeforeUntil: e.withdrewBeforeUntil ?? null };
    return out;
  }

  entry(wallet) {
    return this.cache.get(wallet) ?? this.passing.get(wallet) ?? null;
  }

  // The cached entry at any age, without a call.
  get(wallet) {
    const e = this.entry(wallet);
    return e ? view(e) : null;
  }

  fresh(wallet) {
    const e = this.entry(wallet);
    return e && this.now() - e.readAt < this.ttlMs ? view(e) : null;
  }

  // A wallet read for a check that has since made a record pool is saved from now on.
  promote(wallet) {
    const e = this.passing.get(wallet);
    if (!e || !this.keep(wallet)) return;
    this.passing.delete(wallet);
    this.cache.set(wallet, e);
    this.dirty = true;
  }

  // {made, withdrawn, open, readAt}, or null when it could not be read. retries: 429 retries of this lookup.
  async history(wallet, { lane = 'bg', retries = this.retries } = {}) {
    if (!isAddress(wallet)) return null;
    const hit = this.fresh(wallet);
    if (hit) return hit;
    const ln = lane === 'check' ? 'check' : 'bg';
    const key = `${ln}:${wallet}`;
    if (!this.inflight.has(key)) this.inflight.set(key, this.lookup(wallet, ln, retries).finally(() => this.inflight.delete(key)));
    return this.inflight.get(key);
  }

  // Background calls run one at a time, each at least paceMs after the last one ended.
  // Resolves to a function that hands the lane to the next caller.
  bgTurn() {
    let release;
    const done = new Promise((r) => { release = r; });
    const turn = this.bgTail.then(async () => {
      // A timer can end early by the clock, so look again after waking. Wait again only while the
      // time left shrinks: a clock that does not move (replay) waits once, as before.
      for (let left = Infinity, wait; (wait = this.bgAt + this.paceMs - this.now()) > 0 && wait < left; left = wait) await this.sleep(wait);
    });
    this.bgTail = turn.then(() => done, () => {});
    return turn.then(() => release);
  }

  async lookup(wallet, lane, retries = this.retries) {
    for (let attempt = 0; ; attempt++) {
      // A background lookup keeps the lane through its call and any 429 wait: a slow call never
      // overlaps the next, and a 429 pauses every background lookup. After stop() none starts.
      const release = lane === 'bg' ? await this.bgTurn() : () => {};
      try {
        const hit = lane === 'bg' && this.fresh(wallet); // a check may have read it while this one waited
        if (hit) return hit;
        if (lane === 'bg' && this.stopped) return null;
        mark(this.calls, this.now());
        if (lane === 'bg') this.window.bgStarts.push(this.now());
        let reply;
        try {
          reply = await this.rpc('getProgramAccounts', creatorPoolsParams(wallet), { lane, retries: 0 });
        } finally {
          if (lane === 'bg') this.bgAt = this.now(); // the pace counts from the end of the call
        }
        const entry = this.remember(wallet, decodeCreatorPools(reply));
        this.window.reads[lane]++;
        return entry;
      } catch (e) {
        if (!is429(e)) {
          this.window.failed++;
          this.log.warn('creator history failed', wallet, lane, e);
          return null;
        }
        mark(this.errors429, this.now());
        this.window.http429++;
        if (attempt >= retries) {
          this.window.failed++;
          this.log.warn('creator history got 429', attempt + 1, 'times', wallet, lane);
          return null;
        }
        await this.sleep(this.retryMs * 2 ** attempt);
      } finally {
        release();
      }
    }
  }

  // A read that changes made or withdrawn (or is the first) is passed to onChange(wallet, entry).
  remember(wallet, r) {
    const readAt = this.now();
    const prev = this.entry(wallet);
    const kept = prev?.withdrewBeforeUntil ?? 0;
    const until = r.withdrawn > 0 ? readAt + this.keepWithdrawnMs : 0;
    const e = { made: r.made, withdrawn: r.withdrawn, open: r.open, readAt, withdrewBeforeUntil: Math.max(kept, until) || null };
    this.passing.delete(wallet);
    if (this.keep(wallet)) {
      this.cache.set(wallet, e);
      this.dirty = true;
      this.flush();
    } else {
      this.passing.set(wallet, e);
      if (this.passing.size > this.passingMax) this.passing.delete(this.passing.keys().next().value);
    }
    if (!prev || prev.made !== e.made || prev.withdrawn !== e.withdrawn) {
      try {
        this.onChange?.(wallet, view(e));
      } catch (err) {
        this.log.warn('creator change', wallet, err);
      }
    }
    return view(e);
  }

  withdrewBefore(wallet, opts) {
    return creatorWithdrewBefore(this.entry(wallet), opts);
  }

  // first: a new flag's creator, read before the wallets already queued. fromCheck: a check that ran
  // late; at most checkQueueMax of those wait at a time.
  enqueue(wallet, { first = false, fromCheck = false } = {}) {
    if (this.stopped || !isAddress(wallet)) return false;
    this.promote(wallet);
    if (this.fresh(wallet) || this.first.has(wallet) || (!first && this.queue.has(wallet))) return false;
    if (fromCheck && this.fromChecks.size >= this.checkQueueMax) return false;
    if (first) {
      this.queue.delete(wallet);
      this.first.add(wallet);
    } else {
      this.queue.add(wallet);
      if (fromCheck) this.fromChecks.add(wallet);
    }
    this.drain();
    return true;
  }

  drain() {
    if (!this.draining) this.drainDone = this.run();
    return this.drainDone;
  }

  async run() {
    this.draining = true;
    for (let wallet; !this.stopped && (wallet = this.first.values().next().value ?? this.queue.values().next().value);) {
      try {
        await this.history(wallet, { lane: 'bg' });
      } catch (e) {
        this.log.warn('creator queue', wallet, e);
      }
      this.first.delete(wallet);
      this.queue.delete(wallet);
      this.fromChecks.delete(wallet);
    }
    this.draining = false;
  }

  // Stops the queue; resolves when the lookup in progress is done. Unread wallets are queued again on start.
  stop() {
    this.stopped = true;
    this.first.clear();
    this.queue.clear();
    this.fromChecks.clear();
    return this.drainDone;
  }

  // One log line for the reads since the last one: by lane, 429 replies, failed lookups and the shortest
  // gap between the starts of two background lookups.
  logSummary() {
    const now = this.now();
    const w = this.window;
    const gaps = w.bgStarts.slice(1).map((t, i) => t - w.bgStarts[i]);
    const s = {
      from: w.since, to: now, reads: w.reads.bg + w.reads.check, bg: w.reads.bg, check: w.reads.check,
      http429: w.http429, failed: w.failed, minBgGapMs: gaps.length ? Math.min(...gaps) : null, queued: this.queue.size + this.first.size, cached: this.cache.size,
    };
    const gap = s.minBgGapMs === null ? '-' : `${(s.minBgGapMs / 1000).toFixed(2)} s`;
    this.log.info('creator history', `${s.reads} reads in ${Math.round((now - w.since) / 60_000)} min`, `bg ${s.bg}`, `check ${s.check}`,
      `429s ${s.http429}`, `failed ${s.failed}`, `shortest bg gap ${gap}`, `queued ${s.queued}`, `cached ${s.cached}`);
    this.window = freshWindow(now, w.bgStarts.slice(-1));
    this.lastSummary = s;
    return s;
  }

  stats() {
    const now = this.now();
    return {
      lookupsLastHour: lastHour(this.calls, now),
      errors429LastHour: lastHour(this.errors429, now),
      queued: this.queue.size + this.first.size,
      cached: this.cache.size,
    };
  }
}
