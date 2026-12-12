// Creator history on Solana: every PumpSwap pool a wallet made, from one getProgramAccounts call, the LP
// mints of its pools above 100 units and, on bg, up to 3 LP histories, and whether each pool is withdrawn by
// the rule in lpstate.js.
import fs from 'node:fs';
import path from 'node:path';
import { log as defaultLog } from './log.js';
import { sleep as defaultSleep } from './util.js';
import { PUMP_AMM, WSOL, b58encode, isAddress } from './solana.js';
import { classifyNewest, historyFromCreation } from './chain.js';
import { LOCKED_LP, lpHistory, lpState } from './lpstate.js';

const POOL_DISC = b58encode(Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]));
const SLICE = { offset: 43, length: 168 }; // base mint, quote mint, LP mint, base vault, quote vault, lp_supply
const MINT_SLICE = { offset: 36, length: 8 }; // a mint's supply (SPL Token and Token-2022 alike)
const MINTS_PER_CALL = 100;
const SETTLE_MAX = 3; // pools a background lookup reads the LP history of
const HISTORY_SIGS = 20; // newest LP-mint signatures read for a pool
const HISTORY_TXS = 6; // and the newest of their transactions
const SETTLED_MAX = 5000;
const UNCLEAR_KEPT = 20;
// Withdrawn pools named in an entry: enough to tell whether a flagged pool is the only one (src/flags.js).
const WITHDRAWN_KEPT = 20;
const HOUR = 3_600_000;
// A pool whose LP mint has no signatures on the RPC, or whose history read in full leaves it unclear, is not
// asked again for 6 h under the same lp_supply: with no LP in supply, no LP transaction can change its answer.
const NO_HISTORY_MS = 6 * HOUR;
const STATES = ['withdrawn', 'open', 'burned', 'unclear'];
// Entries read by the rule in lpstate.js. Older ones took every pool above 100 units as open; rule 2 (never
// run live) took half the LP withdrawn as withdrawn, and an earlier lp_supply read as proof of it.
const LP_RULE = 3;
// An entry read by an older rule whose counts this rule may change: one with pools counted open (before
// lpRule), or any pools at all (an earlier lpRule).
const olderRule = (e) => e.lpRule !== LP_RULE && (Number.isFinite(e.lpRule) ? e.made > 0 : e.open > 0);

// Pools whose creator (offset 11) is the wallet, from the base mint (offset 43) to lp_supply (u64 at 203).
export function creatorPoolsParams(wallet) {
  return [PUMP_AMM, {
    encoding: 'base64',
    commitment: 'confirmed',
    dataSlice: SLICE,
    filters: [{ memcmp: { offset: 0, bytes: POOL_DISC } }, { memcmp: { offset: 11, bytes: wallet } }],
  }];
}

// [{pool, lpMint, solVault, lpSupply}] from a creatorPoolsParams reply. solVault is null for a pool with no SOL side.
export function decodeCreatorPools(result) {
  if (!Array.isArray(result)) throw new Error('bad getProgramAccounts reply');
  return result.map((a) => {
    const d = Buffer.from(a?.account?.data?.[0] ?? '', 'base64');
    if (typeof a?.pubkey !== 'string' || d.length !== SLICE.length) throw new Error('bad pool slice');
    const key = (offset) => b58encode(d.subarray(offset - SLICE.offset, offset - SLICE.offset + 32));
    const [base, quote] = [key(43), key(75)];
    const solVault = base === WSOL ? key(139) : quote === WSOL ? key(171) : null;
    return { pool: a.pubkey, lpMint: key(107), solVault, lpSupply: Number(d.readBigUInt64LE(203 - SLICE.offset)) };
  });
}

// One getMultipleAccounts of LP mints, only their supply.
export const mintSupplyParams = (mints) => [mints, { encoding: 'base64', commitment: 'confirmed', dataSlice: MINT_SLICE }];

// The supplies in mintSupplyParams order. A mint that is not there cannot be: LP mints are never closed,
// so the read failed, and the lookup fails with it.
export function decodeMintSupplies(value, mints) {
  if (!Array.isArray(value) || value.length !== mints.length) throw new Error('bad getMultipleAccounts reply');
  return value.map((acc, i) => {
    const d = Buffer.from(acc?.data?.[0] ?? '', 'base64');
    if (d.length !== MINT_SLICE.length) throw new Error(`LP mint ${mints[i]} not read`);
    return Number(d.readBigUInt64LE(0));
  });
}

// What the record knows of a wallet pool with no LP tokens left (src/lpstate.js), for Creators' known():
// 'withdrawn' for a record pull, 'burned' once the tracker read the LP history from creation and found the
// burn (src/tracker.js settleBurnt), else null. A record marked LP burned without that history is not taken.
export function recordLpState(p) {
  if (!p || p.walletMade === false) return null;
  if (p.status === 'pulled') return 'withdrawn';
  return p.lpBurned && !p.chain?.lpUnsettled && historyFromCreation(p) ? 'burned' : null;
}

// {made, withdrawn, open, burned, unclear, unclearPools, withdrawnPools, burnedPools} from pools with a state each.
export function creatorCounts(pools) {
  const n = Object.fromEntries(STATES.map((k) => [k, pools.filter((p) => p.state === k).length]));
  const named = (state, max) => pools.filter((p) => p.state === state).map((p) => p.pool).slice(0, max);
  return {
    made: pools.length, ...n, unclearPools: named('unclear', UNCLEAR_KEPT), withdrawnPools: named('withdrawn', WITHDRAWN_KEPT), burnedPools: named('burned', WITHDRAWN_KEPT),
  };
}

const is429 = (e) => e?.status === 429 || /\b429\b/.test(String(e?.message ?? ''));
const count = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
const view = (e) => ({
  made: e.made, withdrawn: e.withdrawn, open: e.open, burned: e.burned ?? 0, unclear: e.unclear ?? 0, unclearPools: e.unclearPools ?? [], readAt: e.readAt,
});

// The creator rule, for the server and the skip list alike: the latest read, at any age, shows a
// withdrawn pool other than this one. An entry that names its withdrawn pools (withdrawnPools, up to 20)
// says whether pool is one of them. An older entry does not: poolWithdrawn says this pool is withdrawn and
// counted in the read.
export function creatorWithdrewBefore(entry, { pool = null, poolWithdrawn = false } = {}) {
  if (!entry || !Number.isFinite(entry.withdrawn)) return false;
  const self = Array.isArray(entry.withdrawnPools) && pool ? entry.withdrawnPools.includes(pool) : poolWithdrawn;
  return entry.withdrawn - (self ? 1 : 0) > 0;
}

// withdrewBeforeUntil is kept as data only: an entry saved without it gets readAt + keepMs, like one of ours.
// An entry saved before burned and unclear were counted has neither: its open pools are counted open.
function entryOf(e, keepMs) {
  if (!e || ![e.made, e.withdrawn, e.readAt].every(Number.isFinite)) return null;
  const until = Number.isFinite(e.withdrewBeforeUntil) ? e.withdrewBeforeUntil : e.withdrawn > 0 ? e.readAt + keepMs : null;
  const [burned, unclear] = [count(e.burned), count(e.unclear)];
  const unclearPools = Array.isArray(e.unclearPools) ? e.unclearPools.filter(isAddress).slice(0, UNCLEAR_KEPT) : [];
  const lane = e.lane === 'check' ? 'check' : 'bg';
  const out = { made: e.made, withdrawn: e.withdrawn, open: e.made - e.withdrawn - burned - unclear, burned, unclear, unclearPools, readAt: e.readAt, withdrewBeforeUntil: until, lane };
  if (Array.isArray(e.withdrawnPools)) out.withdrawnPools = e.withdrawnPools.filter(isAddress).slice(0, WITHDRAWN_KEPT);
  if (Array.isArray(e.burnedPools) && e.burnedPools.length) out.burnedPools = e.burnedPools.filter(isAddress).slice(0, WITHDRAWN_KEPT);
  if (e.settleFailed === true) out.settleFailed = true;
  return Number.isInteger(e.lpRule) && e.lpRule > 0 ? { ...out, lpRule: e.lpRule } : out;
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
  // known(pool): 'withdrawn' or 'burned' when the record already knows (a record pull, a wallet pool with
  // its LP burned), else null. earlierLp(pool): the pool's lp_supply when the new-pool log first saw it.
  constructor({
    rpc, file = null, now = Date.now, sleep = defaultSleep, log = defaultLog, onChange = null, keep = () => true,
    known = () => null, earlierLp = () => null,
    paceMs = 3000, ttlMs = 600_000, keepWithdrawnMs = 86_400_000, retries = 3, retryMs = 2000, saveMs = 60_000,
    passingMax = 5000, checkQueueMax = 50,
  } = {}) {
    this.rpc = rpc;
    this.known = known;
    this.earlierLp = earlierLp;
    this.settled = new Map(); // pool -> {lpSupply, state, until}: burnt pools whose history was read
    this.settleTried = new Map(); // pool -> when its history read last failed: it waits behind the others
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
    for (const [wallet, e] of this.cache) {
      out[wallet] = { ...view(e), ...(Array.isArray(e.withdrawnPools) ? { withdrawnPools: e.withdrawnPools } : {}), withdrewBeforeUntil: e.withdrewBeforeUntil ?? null };
    }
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

  // A read by an older rule is never fresh, at any age: a restart on this rule reads it again at once. bg: a
  // read that left pools unclear on the check lane (which reads no LP history), or whose LP history read
  // failed (settleFailed), is not fresh for the background, which reads their history.
  fresh(wallet, { bg = false } = {}) {
    const e = this.entry(wallet);
    if (!e || this.now() - e.readAt >= this.ttlMs || olderRule(e)) return null;
    return bg && ((e.lane === 'check' && e.unclear > 0) || e.settleFailed) ? null : view(e);
  }

  // Read before the rule in lpstate.js with pools counted open: some of them may be withdrawn after a burn of
  // some LP. Or read by an earlier version of that rule, whose withdrawn and burned counts may differ. Or
  // read by this rule with an LP history read that failed. The tracker reads these again on start, and its
  // creator sweep while a read fails (readAgain).
  oldRule(wallet) {
    const e = this.entry(wallet);
    if (!e) return false;
    return e.lpRule === LP_RULE ? !!e.settleFailed : olderRule(e);
  }

  // Saved wallets whose last lookup could not read an LP history.
  settleFailed() {
    return [...this.cache].filter(([, e]) => e.settleFailed).map(([w]) => w);
  }

  // Saved wallets to look up again (oldRule): src/tracker.js creatorSweep reads them 30 min after their read.
  readAgain() {
    return [...this.cache.keys()].filter((w) => this.oldRule(w));
  }

  // A wallet read for a check that has since made a record pool is saved from now on.
  promote(wallet) {
    const e = this.passing.get(wallet);
    if (!e || !this.keep(wallet)) return;
    this.passing.delete(wallet);
    this.cache.set(wallet, e);
    this.dirty = true;
  }

  // {made, withdrawn, open, burned, unclear, unclearPools, readAt}, or null when it could not be read.
  // retries: 429 retries of this lookup.
  async history(wallet, { lane = 'bg', retries = this.retries } = {}) {
    if (!isAddress(wallet)) return null;
    const ln = lane === 'check' ? 'check' : 'bg';
    const hit = this.fresh(wallet, { bg: ln === 'bg' });
    if (hit) return hit;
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
        const hit = lane === 'bg' && this.fresh(wallet, { bg: true }); // a check may have read it while this one waited
        if (hit) return hit;
        if (lane === 'bg' && this.stopped) return null;
        mark(this.calls, this.now());
        if (lane === 'bg') this.window.bgStarts.push(this.now());
        let pools;
        try {
          pools = await this.read(wallet, lane);
        } finally {
          if (lane === 'bg') this.bgAt = this.now(); // the pace counts from the end of the calls
        }
        const entry = this.remember(wallet, { ...creatorCounts(pools), settleFailed: pools.some((p) => p.settleFailed) }, lane);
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

  // The wallet's pools, each with its state (lpstate.js). lp_supply at the 100 locked units is withdrawn;
  // above it the LP mint's supply is read (one call per 100 pools). A pool with no LP in supply and
  // lp_supply above 100 burnt some LP: the record or a history read already done may say what it is; else
  // a background lookup reads its LP history (up to 3 pools), and a check lookup leaves it unclear. The
  // new-pool log's earlier lp_supply read does not know who withdrew: a pool it shows withdrawn is read
  // first, and stays unclear until its history says so. Fails when the pools or the LP mints cannot be
  // read; a failed history read leaves that pool unclear (settleFailed), and the next lookups read the
  // others first. A check lookup, which reads no history, takes a pool the last read of this rule named
  // withdrawn or burned (withdrawnPools, burnedPools) as that: after a restart the history reads are not in
  // memory (settled), and the check would otherwise turn them back into unclear.
  async read(wallet, lane) {
    const pools = decodeCreatorPools(await this.rpc('getProgramAccounts', creatorPoolsParams(wallet), { lane, retries: 0 }));
    const above = pools.filter((p) => p.lpSupply > LOCKED_LP);
    for (let i = 0; i < above.length; i += MINTS_PER_CALL) {
      const part = above.slice(i, i + MINTS_PER_CALL);
      const mints = part.map((p) => p.lpMint);
      const res = await this.rpc('getMultipleAccounts', mintSupplyParams(mints), { lane, retries: 0 });
      decodeMintSupplies(res?.value, mints).forEach((m, k) => { part[k].mintSupply = m; });
    }
    let settles = lane === 'bg' ? SETTLE_MAX : 0;
    const last = lane === 'check' ? this.entry(wallet) : null;
    const named = (pool) => (last?.lpRule !== LP_RULE ? null : last.withdrawnPools?.includes(pool) ? 'withdrawn' : last.burnedPools?.includes(pool) ? 'burned' : null);
    const open = [];
    for (const p of pools) {
      const s = lpState({ lpSupply: p.lpSupply, mintSupply: p.lpSupply > LOCKED_LP ? p.mintSupply : 0, earlierLpSupply: this.earlierLp(p.pool) });
      const lead = s.state === 'withdrawn' && s.from === 'earlier';
      p.state = lead ? 'unclear' : s.state;
      if (p.state !== 'unclear') continue;
      const known = this.known(p.pool);
      const done = this.settled.get(p.pool);
      if (known === 'withdrawn' || known === 'burned') p.state = known;
      else if (done?.lpSupply === p.lpSupply && !(done.until <= this.now())) p.state = done.state;
      else if (named(p.pool)) p.state = named(p.pool);
      else open.push({ p, lead });
    }
    // Leads first: creatorWithdrewBefore needs one withdrawn pool. Among them, pools whose read failed
    // last, longest ago first, after the others.
    const failedAt = (x) => this.settleTried.get(x.p.pool) ?? -Infinity;
    const order = (list) => list.sort((a, b) => failedAt(a) - failedAt(b));
    for (const { p } of [...order(open.filter((x) => x.lead)), ...order(open.filter((x) => !x.lead))]) {
      if (!(settles > 0 && p.solVault)) continue;
      settles--;
      const r = await this.settle(wallet, p, lane);
      p.state = r.state;
      if (r.failed) {
        p.settleFailed = true;
        this.settleTried.delete(p.pool);
        this.settleTried.set(p.pool, this.now());
        if (this.settleTried.size > SETTLED_MAX) this.settleTried.delete(this.settleTried.keys().next().value);
      } else this.settleTried.delete(p.pool);
    }
    return pools;
  }

  // The LP history of a pool with no LP in supply: its newest 20 signatures and up to 6 of their
  // transactions. It is withdrawn when the creator's withdraws took 95% of the LP, burned when the whole
  // history from creation shows it was not, else unclear. The history is read after the pool account and
  // the LP mint: when it is from the creation and matches the mint read, its own lp_supply decides
  // (lpstate.js), so a withdraw that landed after the pool account was read is not taken for a burn.
  // Returns {state, failed}: failed when a call failed or a transaction was not served, so the lookup is
  // not taken as a full read (oldRule, fresh). An empty signature list (the RPC no longer keeps them: every
  // LP mint has its creation), or every transaction read and still unclear, leaves it unclear for 6 h under
  // this lp_supply, so each lookup does not ask again.
  async settle(wallet, p, lane) {
    const unclear = (failed) => ({ state: 'unclear', failed });
    const wait = () => this.keepSettled(p.pool, { lpSupply: p.lpSupply, state: 'unclear', until: this.now() + NO_HISTORY_MS });
    try {
      const sigs = await this.rpc('getSignaturesForAddress', [p.lpMint, { limit: HISTORY_SIGS, commitment: 'confirmed' }], { lane, retries: 0 });
      if (!Array.isArray(sigs)) return unclear(true);
      if (!sigs.length) {
        wait();
        return unclear(false);
      }
      const ok = sigs.filter((x) => x?.signature && !x.err);
      const txs = [];
      for (const x of ok.slice(0, HISTORY_TXS)) {
        const tx = await this.rpc('getTransaction', [x.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }], { lane, retries: 0 });
        if (!tx) return unclear(true);
        txs.push(tx);
      }
      const complete = sigs.length < HISTORY_SIGS && txs.length === ok.length;
      const { entries, start } = classifyNewest(txs, { creator: wallet, lpMint: p.lpMint, solVault: p.solVault }, 0);
      const { state, burnt } = lpState({ lpSupply: p.lpSupply, mintSupply: 0, history: lpHistory(entries, { complete, start }) });
      if (state === 'withdrawn' || state === 'burned') {
        // Kept under lp_supply as the history counts it (100 + the LP burnt, none in supply).
        this.keepSettled(p.pool, { lpSupply: LOCKED_LP + burnt, state });
        return { state, failed: false };
      }
      wait();
      return unclear(false);
    } catch (e) {
      this.log.warn('creator pool history failed', p.pool, lane, e);
      return unclear(true);
    }
  }

  keepSettled(pool, x) {
    this.settled.delete(pool);
    this.settled.set(pool, x);
    if (this.settled.size > SETTLED_MAX) this.settled.delete(this.settled.keys().next().value);
  }

  // A read that changes made or withdrawn (or is the first) is passed to onChange(wallet, entry). A check
  // read reads no LP history, so it cannot clear a failed one: settleFailed stays while it leaves a pool
  // unclear, and oldRule() and settleFailed() still pick the wallet for the background.
  remember(wallet, r, lane = 'bg') {
    const readAt = this.now();
    const prev = this.entry(wallet);
    const kept = prev?.withdrewBeforeUntil ?? 0;
    const until = r.withdrawn > 0 ? readAt + this.keepWithdrawnMs : 0;
    const ln = lane === 'check' ? 'check' : 'bg';
    const failed = r.settleFailed || (ln === 'check' && !!prev?.settleFailed && (r.unclear ?? 0) > 0);
    const e = {
      made: r.made, withdrawn: r.withdrawn, open: r.open, burned: r.burned ?? 0, unclear: r.unclear ?? 0, unclearPools: r.unclearPools ?? [],
      withdrawnPools: r.withdrawnPools ?? [], readAt, withdrewBeforeUntil: Math.max(kept, until) || null, lane: ln, lpRule: LP_RULE,
      ...(r.burnedPools?.length ? { burnedPools: r.burnedPools } : {}),
      ...(failed ? { settleFailed: true } : {}),
    };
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
    if (this.fresh(wallet, { bg: true }) || this.first.has(wallet) || (!first && this.queue.has(wallet))) return false;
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
