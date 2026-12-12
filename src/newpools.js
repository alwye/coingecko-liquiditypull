// New-pool logger: every new PumpSwap SOL pool, the wallet that made it, and its LP supply
// again at 15 min, 1 h and 6 h of age. Rows go to DATA_DIR/newpools/<UTC day>.jsonl. Data only, no UI.
import fs from 'node:fs';
import path from 'node:path';
import { log as defaultLog } from './log.js';
import { decodePool, isAddress, PUMP_AMM, WSOL } from './solana.js';
import { poolRow } from './signals.js';
import { chunk, utcDay } from './util.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
// New pools reach the API up to about 2.5 min after they are made.
const MARGIN_MS = 3 * MIN;
// LP re-reads, in minutes of age. A read is due from its mark until twice the mark.
export const MARKS = [15, 60, 360];
const MAX_KEYS = 100;
// Polls a new pool waits for a chain read before it is logged without one.
const MAX_TRIES = 3;
const QUERY = { networks: 'solana', dexes: 'pumpswap', sort: 'pool_created_at_desc', include: 'base_token,quote_token' };
const POOL_SLICE = { offset: 0, length: 211 };
const LP_SLICE = { offset: 203, length: 8 };

const included = (res) => new Map((res?.included || []).map((i) => [i.id, i.attributes || {}]));
const otherMint = (a, b) => (a === WSOL ? b : b === WSOL ? a : null);

// One pool account read with POOL_SLICE: {mint, creator, walletMade, lpSupply}, or null if it is not a PumpSwap SOL pool.
export function readNewPool(acc) {
  if (!acc || acc.owner !== PUMP_AMM) return null;
  let info;
  try {
    info = decodePool(Buffer.from(acc.data[0], 'base64'));
  } catch {
    return null;
  }
  const mint = otherMint(info.baseMint, info.quoteMint);
  return mint ? { mint, creator: info.creator, walletMade: !info.canonical, lpSupply: info.lpSupply } : null;
}

// One pool account read with LP_SLICE. A closed or missing account comes back null.
export function readLpSupply(acc) {
  if (!acc) return { lpSupply: null, closed: true };
  const b = Buffer.from(acc.data?.[0] ?? '', 'base64');
  return { lpSupply: b.length >= 8 ? Number(b.readBigUInt64LE(0)) : null };
}

// The re-read due at time t for a pool made at createdAt, or null.
export function dueMark(createdAt, done, t) {
  const age = (t - createdAt) / MIN;
  const m = MARKS.find((x) => age >= x && age < 2 * x);
  return m === undefined || done.includes(m) ? null : m;
}

function poolEntry({ r, seenAt }, c) {
  return {
    type: 'pool',
    pool: r.pool,
    mint: c.mint,
    symbol: c.mint === r.quoteMint ? r.quoteSymbol : r.symbol,
    createdAt: r.createdAt,
    seenAt,
    creator: c.creator,
    walletMade: c.walletMade,
    reserveUsd: r.reserveUsd,
    vol24: r.vol.h24,
    buyers24: r.tx.h24.buyers,
    sellers24: r.tx.h24.sellers,
    lpSupply: c.lpSupply,
  };
}

// Rows of one day file. A line cut short by a crash is skipped, and the file gets a newline so the next row starts clean.
function loadRows(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  if (text && !text.endsWith('\n')) fs.appendFileSync(file, '\n');
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // Cut short.
    }
  }
  return rows;
}

export class NewPoolLogger {
  constructor({ cg, rpc, dir, now = Date.now, log = defaultLog }) {
    Object.assign(this, { cg, rpc, now, log });
    this.dir = path.join(dir, 'newpools');
    fs.mkdirSync(this.dir, { recursive: true });
    this.seen = new Map(); // pool -> seenAt, for pools already handled
    this.due = new Map(); // pool -> { createdAt, done: [marks read] }
    this.pending = new Map(); // pool -> { r, seenAt, tries }: new pools waiting for a chain read
    this.counts = new Map(); // UTC day -> { pools, rereads }
    this.lpMax = new Map(); // pool -> highest lp_supply read, for lpSeen()
    this.polls = 0;
    this.pagesRead = 0;
    this.lastPollAt = null; // start of the last poll that read page 1
    this.newest = null; // newest pool_created_at on page 1 at that poll
    this.lastGapMin = null;
    this.lastSeenAt = null; // newest seenAt in the files: about when the previous run last polled
    this.running = null;
    this.load();
  }

  file(day) {
    return path.join(this.dir, `${day}.jsonl`);
  }

  count(day) {
    if (!this.counts.has(day)) this.counts.set(day, { pools: 0, rereads: 0 });
    return this.counts.get(day);
  }

  // Rebuild the seen and due lists from yesterday's and today's files.
  load() {
    const t = this.now();
    const pools = [];
    const done = new Map();
    for (const day of [utcDay(t - DAY), utcDay(t)]) {
      for (const row of loadRows(this.file(day))) {
        if (row?.type === 'pool' && isAddress(row.pool)) {
          pools.push(row);
          this.count(day).pools++;
          this.noteLp(row);
        } else if (row?.type === 'lp') {
          this.count(day).rereads++;
          done.set(row.pool, [...(done.get(row.pool) || []), row.ageMin]);
          this.noteLp(row);
        }
      }
    }
    for (const row of pools) {
      this.seen.set(row.pool, row.seenAt);
      if (row.seenAt > (this.lastSeenAt ?? 0)) this.lastSeenAt = row.seenAt;
      if (row.createdAt > (this.newest ?? 0)) this.newest = row.createdAt;
      this.schedule(row, done.get(row.pool) || [], t);
    }
  }

  noteLp(row) {
    if (!Number.isFinite(row?.lpSupply) || !isAddress(row.pool)) return;
    if (!(this.lpMax.get(row.pool) >= row.lpSupply)) this.lpMax.set(row.pool, row.lpSupply);
  }

  // The highest lp_supply this log read for a pool (when first seen and at its re-reads), or null. lp_supply
  // rises only by a deposit and falls only by a withdraw, so this less the lp_supply now is at least the LP
  // withdrawn since (src/lpstate.js earlierLpSupply). Kept for pools of the last two days.
  lpSeen(pool) {
    return this.lpMax.get(pool) ?? null;
  }

  // Every logged pool with a creation time gets LP re-reads, also one logged without a chain read.
  schedule(row, done, t) {
    const last = MARKS.at(-1);
    if (!Number.isFinite(row.createdAt)) return;
    if (done.includes(last) || t - row.createdAt >= 2 * last * MIN) return;
    this.due.set(row.pool, { createdAt: row.createdAt, done });
  }

  // One poll. A call made while a poll runs gets that poll.
  poll() {
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async run() {
    const t = this.now();
    this.polls++;
    this.prune(t);
    const out = { at: t, pages: 0, newPools: 0, logged: 0, rereads: 0, gapMin: null };
    let failure = null;
    for (const step of [() => this.readPages(t, out), () => this.readNew(t, out), () => this.reread(out)]) {
      try {
        await step();
      } catch (e) {
        failure ??= e;
      }
    }
    this.log.info(`new pools: ${out.pages} pages, ${out.newPools} new, ${out.logged} logged, ${out.rereads} LP re-reads`);
    if (failure) throw failure;
    return out;
  }

  // Page 1 of the newest PumpSwap pools, and page 2 when page 1 does not reach back to what the previous
  // poll could not see. The first poll after a start reaches back from the newest seenAt in the files, so a
  // restart costs at most one more page.
  async readPages(t, out) {
    const prev = this.lastPollAt;
    const need = this.reach(prev ?? this.lastSeenAt);
    const top = this.queue(await this.cg.megafilter({ ...QUERY, page: 1 }), t, out);
    this.pagesRead++;
    out.pages++;
    this.lastPollAt = t;
    this.newest = top.newest ?? this.newest;
    let oldest = top.oldest;
    try {
      if (need !== null && oldest !== null && oldest > need) {
        const older = this.queue(await this.cg.megafilter({ ...QUERY, page: 2 }), t, out).oldest;
        this.pagesRead++;
        out.pages++;
        if (older !== null) oldest = Math.min(oldest, older);
      }
    } finally {
      this.noteGap(oldest, need, out);
    }
  }

  // How far back the pages must reach: 3 min before the previous poll, or the newest pool that poll read
  // if it is older (the API had not listed anything newer yet).
  reach(from) {
    return from === null ? null : Math.min(from - MARGIN_MS, this.newest ?? Infinity);
  }

  // Minutes of pool creation between what the pages had to reach and the oldest pool read now.
  noteGap(oldest, need, out) {
    if (oldest === null || need === null) return;
    const gap = Math.max(0, Math.round((oldest - need) / MIN * 10) / 10);
    this.lastGapMin = gap;
    out.gapMin = gap;
    if (gap > 0) this.log.warn(`new pools: pools made from ${new Date(need).toISOString()} to ${new Date(oldest).toISOString()} were not read (${gap} min)`);
  }

  // Queue a page's unseen SOL pools for a chain read. Returns the page's oldest and newest pool_created_at.
  queue(res, t, out) {
    const inc = included(res);
    let oldest = null;
    let newest = null;
    for (const p of res?.data || []) {
      const r = poolRow(p, inc);
      if (Number.isFinite(r.createdAt)) {
        if (oldest === null || r.createdAt < oldest) oldest = r.createdAt;
        if (newest === null || r.createdAt > newest) newest = r.createdAt;
      }
      if (!isAddress(r.pool) || this.seen.has(r.pool) || this.pending.has(r.pool)) continue;
      if (!otherMint(r.baseMint, r.quoteMint)) continue;
      this.pending.set(r.pool, { r, seenAt: t, tries: 0 });
      out.newPools++;
    }
    return { oldest, newest };
  }

  async accounts(keys, dataSlice) {
    const res = await this.rpc('getMultipleAccounts', [keys, { encoding: 'base64', commitment: 'confirmed', dataSlice }], { lane: 'bg' });
    if (!Array.isArray(res?.value) || res.value.length !== keys.length) throw new Error('getMultipleAccounts: unexpected reply');
    return res.value;
  }

  // Read the creator, mints and lp_supply of queued pools and log them. A pool with no chain read
  // after MAX_TRIES polls is logged with what the API showed and null chain fields.
  async readNew(t, out) {
    let failure = null;
    for (const keys of chunk([...this.pending.keys()], MAX_KEYS)) {
      let values = null;
      try {
        values = await this.accounts(keys, POOL_SLICE);
      } catch (e) {
        failure ??= e;
      }
      const done = [];
      for (const [i, pool] of keys.entries()) {
        const item = this.pending.get(pool);
        if (values?.[i]) {
          const chain = readNewPool(values[i]);
          if (!chain) this.log.warn(`new pools: ${pool} is not a PumpSwap SOL pool on chain`);
          done.push({ item, row: chain && poolEntry(item, chain) });
        } else if (item.tries + 1 >= MAX_TRIES) {
          const mint = otherMint(item.r.baseMint, item.r.quoteMint);
          done.push({ item, row: poolEntry(item, { mint, creator: null, walletMade: null, lpSupply: null }) });
        } else {
          item.tries++;
        }
      }
      const rows = done.map((d) => d.row).filter(Boolean);
      this.write(rows);
      for (const { item } of done) {
        this.pending.delete(item.r.pool);
        this.seen.set(item.r.pool, item.seenAt);
      }
      for (const row of rows) this.schedule(row, [], t);
      out.logged += rows.length;
    }
    if (failure) throw failure;
  }

  // Read lp_supply again for pools at a mark, 100 a call.
  async reread(out) {
    const t = this.now();
    const jobs = [];
    for (const [pool, d] of this.due) {
      if (t - d.createdAt >= 2 * MARKS.at(-1) * MIN) this.due.delete(pool);
      else {
        const m = dueMark(d.createdAt, d.done, t);
        if (m !== null) jobs.push({ pool, m, d });
      }
    }
    let failure = null;
    for (const part of chunk(jobs, MAX_KEYS)) {
      let values;
      try {
        values = await this.accounts(part.map((j) => j.pool), LP_SLICE);
      } catch (e) {
        failure ??= e;
        continue;
      }
      this.write(part.map((j, i) => ({ type: 'lp', pool: j.pool, at: t, ageMin: j.m, ...readLpSupply(values[i]) })));
      for (const j of part) {
        j.d.done.push(j.m);
        if (j.m === MARKS.at(-1)) this.due.delete(j.pool);
      }
      out.rereads += part.length;
    }
    if (failure) throw failure;
  }

  // Append rows to the file of their UTC day: seenAt for pools, at for re-reads.
  write(rows) {
    const byDay = new Map();
    for (const row of rows) {
      const day = utcDay(row.type === 'pool' ? row.seenAt : row.at);
      byDay.set(day, [...(byDay.get(day) || []), row]);
    }
    for (const row of rows) this.noteLp(row);
    for (const [day, list] of byDay) {
      fs.appendFileSync(this.file(day), list.map((x) => JSON.stringify(x)).join('\n') + '\n');
      const c = this.count(day);
      for (const x of list) c[x.type === 'pool' ? 'pools' : 'rereads']++;
    }
  }

  // Pools older than two days no longer show on the newest pages.
  prune(t) {
    for (const [pool, at] of this.seen) if (!(at > t - 2 * DAY)) this.seen.delete(pool);
    for (const pool of this.lpMax.keys()) if (!this.seen.has(pool) && !this.due.has(pool)) this.lpMax.delete(pool);
    const keep = [utcDay(t), utcDay(t - DAY)];
    for (const day of this.counts.keys()) if (!keep.includes(day)) this.counts.delete(day);
  }

  stats() {
    const c = this.counts.get(utcDay(this.now())) || { pools: 0, rereads: 0 };
    return { polls: this.polls, pagesRead: this.pagesRead, poolsToday: c.pools, rereadsToday: c.rereads, lastPollAt: this.lastPollAt, lastGapMin: this.lastGapMin };
  }
}
