// The track record: which flags count, Kaplan-Meier from the flag, the summary and the CSV. Pure.
import { firstScanAt } from './migrate.js';
import { historyFromCreation } from './chain.js';
import { attributionLine } from './util.js';

const MIN = 60_000;
const WINDOW_MIN = 30;
const MIN_AT_RISK = 10; // below this, no rate
const TABLE_MIN = [5, 15, 30, 60, 120];
const CURVE_MAX_MIN = 180; // the board's chart: the share pulled at each whole minute up to 3 h
const NEXT_MIN = [0, 15, 30, 60];
const TOP_WALLETS = 10;
const EPS = 1e-12;

// One rule for every record figure: made by a wallet, LP not burned, flagged in an on-time
// scan, and holding SOL when first seen. A pool with no LP in supply at its flag whose LP history is not
// read yet (chain.lpUnsettled, src/tracker.js settleBurnt) waits outside the counts: it may be a lock.
const lpUnread = (p) => !!p.chain?.lpUnsettled;
export const counted = (p) => p.walletMade !== false && !p.lpBurned && !lpUnread(p) && !p.coldStart && !p.seenEmpty;
const countedWithLate = (p) => p.walletMade !== false && !p.lpBurned && !lpUnread(p) && !p.seenEmpty;

// Why a pool is listed but not counted (the first reason that applies), or null if it counts.
export function notCountedReason(p) {
  if (p.seenEmpty) return 'seenEmpty';
  if (lpUnread(p)) return 'lpUnread';
  if (p.lpBurned || p.walletMade === false) return 'lpBurned';
  if (p.coldStart) return 'coldStart';
  return null;
}

function censoredAt(p, now) {
  if (p.status === 'stopped') return p.stoppedAt ?? now;
  if (p.status === 'emptied') return p.emptiedAt ?? now;
  return now;
}

// When a pulled pool was pulled: the block time, else (a pull found from the vault) when it was seen.
export function pullTime(p) {
  if (p.status !== 'pulled') return null;
  if (Number.isFinite(p.pull?.at)) return p.pull.at;
  return Number.isFinite(p.pull?.seenAt) ? p.pull.seenAt : null;
}

// Minutes from the flag to the pull (event) or to the time the pool stopped being at risk.
// Counted pools only, unless another filter is given. A pull with no time at all has no place on
// the axis (NaN), and kaplanMeier leaves it out.
export function rowsFor(pools, now, include = counted) {
  if (!Number.isFinite(now)) throw new TypeError('rowsFor: now must be a time in ms');
  return pools.filter(include).map((p) => {
    const event = p.status === 'pulled';
    const end = event ? pullTime(p) ?? NaN : censoredAt(p, now);
    return { pool: p.pool, minutes: Math.max(0, (end - p.flaggedAt) / MIN), event };
  });
}

// S steps down at each distinct pull time t by the share of pools at risk at t (minutes >= t,
// so a pool censored at t still counts) that were pulled at t. A row with no usable time (a pool
// with no flag time) has no place on the axis and is left out; NaN would also stall the loop.
export function kaplanMeier(rows) {
  const sorted = rows.filter((r) => Number.isFinite(r.minutes)).sort((a, b) => a.minutes - b.minutes);
  const steps = [];
  let s = 1;
  for (let i = 0, j = 0; i < sorted.length; i = j) {
    const t = sorted[i].minutes;
    let pulled = 0;
    for (; j < sorted.length && sorted[j].minutes === t; j++) if (sorted[j].event) pulled++;
    if (!pulled) continue;
    const risk = sorted.length - i;
    s *= 1 - pulled / risk;
    steps.push({ t, atRisk: risk, pulled, s });
  }
  return { n: sorted.length, events: sorted.filter((r) => r.event).length, times: sorted.map((r) => r.minutes), steps };
}

export const atRisk = (km, t) => km.times.filter((x) => x >= t).length;

export function survivalAt(km, t) {
  let s = 1;
  for (const step of km.steps) {
    if (step.t > t) break;
    s = step.s;
  }
  return s;
}

// 1 - S(t), or null where no pool is at risk at t: past the last observation S is not known.
export const pulledBy = (km, t) => (atRisk(km, t) > 0 ? 1 - survivalAt(km, t) : null);

export const medianMin = (km) => km.steps.find((x) => x.s <= 0.5 + EPS)?.t ?? null;

// 1 - S(t) at each whole minute from the flag while at least MIN_AT_RISK pools are at risk, to 4 places:
// the curve the board draws. It stops where too few pools are left to say.
export function pulledCurve(km, max = CURVE_MAX_MIN) {
  const times = [...km.times].sort((a, b) => a - b);
  const out = [];
  let i = 0; // times[i] is the first time >= t: times.length - i pools are at risk at t
  let j = 0;
  let s = 1;
  for (let t = 0; t <= max; t++) {
    while (i < times.length && times[i] < t) i++;
    if (times.length - i < MIN_AT_RISK) break;
    while (j < km.steps.length && km.steps[j].t <= t) s = km.steps[j++].s;
    out.push({ t, pulled: Math.round((1 - s) * 1e4) / 1e4 });
  }
  return out;
}

// Of pools still at risk t minutes after the flag, the share pulled in the next 30 minutes.
export function nextRisk(km, t) {
  const s = survivalAt(km, t);
  if (atRisk(km, t) < MIN_AT_RISK || !(s > 0)) return null;
  return 1 - survivalAt(km, t + WINDOW_MIN) / s;
}

// The "Next 30 min" cell of a trading pool, or null when it stays blank.
export function rowRisk(km, minutesSinceFlag) {
  const rate = nextRisk(km, minutesSinceFlag);
  return rate === null ? null : { rate, atRisk: atRisk(km, minutesSinceFlag) };
}

const sum = (xs) => xs.reduce((a, x) => a + (Number.isFinite(x) ? x : 0), 0);

function signers(pools) {
  const pulls = pools.filter((p) => p.status === 'pulled');
  const read = pulls.filter((p) => Array.isArray(p.pull?.signers));
  return {
    pulls: pulls.length,
    read: read.length,
    byCreator: read.filter((p) => p.pull.byCreator === true).length,
    otherWallet: read.filter((p) => p.pull.byCreator === false).length,
  };
}

// Adds signed without the creator, over pools whose LP-mint history was read from their creation. A pool
// adopted live is read from its flag on, so its adds before the flag were never seen: not counted here.
function outsideAdds(pools) {
  const read = pools.filter(historyFromCreation);
  const adds = read.flatMap((p) => p.liq || []).filter((e) => e.kind === 'add' && e.byCreator === false);
  return { poolsRead: read.length, adds: adds.length };
}

// How many wallets made the pools, and the wallets that made more than one of them. Each top wallet carries
// how many of its pools (of these) were pulled, so the board can say what it did with them.
function clusters(pools) {
  const made = new Map();
  const pulled = new Map();
  for (const p of pools) {
    const w = p.chain?.creator;
    if (!w) continue;
    made.set(w, (made.get(w) || 0) + 1);
    if (p.status === 'pulled') pulled.set(w, (pulled.get(w) || 0) + 1);
  }
  const multi = [...made].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return {
    makers: made.size,
    pools: sum(multi.map(([, n]) => n)),
    wallets: multi.length,
    topWallets: multi.slice(0, TOP_WALLETS).map(([wallet, n]) => ({ wallet, pools: n, pulled: pulled.get(wallet) || 0 })),
  };
}

// The middle of the finite numbers in xs (the mean of the two middle ones for an even count), or null.
export function median(xs) {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// What a typical counted pool looked like when it was picked (the API's numbers at the flag), and how long a
// pulled one lived, from its creation to the pull. Medians; n says how many pools each one is over.
function typical(pools) {
  const at = (k) => pools.map((p) => p.atFlag?.[k]);
  const life = pools.filter((p) => p.status === 'pulled').map((p) => {
    const t = pullTime(p);
    return Number.isFinite(t) && Number.isFinite(p.createdAt) ? (t - p.createdAt) / MIN : null;
  });
  return {
    atPick: {
      n: pools.length,
      ageMin: median(pools.map((p) => (Number.isFinite(p.flaggedAt) && Number.isFinite(p.createdAt) ? (p.flaggedAt - p.createdAt) / MIN : null))),
      reserveUsd: median(at('reserveUsd')),
      buyers: median(at('buyers')),
      sellers: median(at('sellers')),
      turnoverDay: median(at('turnoverDay')),
      // Volume so far over the reserve: turnoverDay is the rule's rate a day, which counts a pool under
      // 1 h old as 1 h old and scales its volume to 24 h (src/signals.js turnover). Undone here.
      tradedSoFar: median(pools.map((p) => {
        const a = p.atFlag || {};
        if (!Number.isFinite(a.turnoverDay)) return null;
        const h = Number.isFinite(a.ageHours) ? a.ageHours : Number.isFinite(p.flaggedAt) && Number.isFinite(p.createdAt) ? (p.flaggedAt - p.createdAt) / (60 * MIN) : 24;
        return (a.turnoverDay * Math.min(24, Math.max(1, h))) / 24;
      })),
    },
    life: { n: life.filter(Number.isFinite).length, medianMin: median(life) },
  };
}

export function summary(pools, now) {
  const inRecord = pools.filter(counted);
  const status = (s) => inRecord.filter((p) => p.status === s).length;
  const left = (reason) => pools.filter((p) => notCountedReason(p) === reason);
  const seen = left('seenEmpty');
  const burned = left('lpBurned');
  const km = kaplanMeier(rowsFor(pools, now));
  const late = kaplanMeier(rowsFor(pools, now, countedWithLate));
  return {
    from: firstScanAt(pools),
    to: now,
    counted: {
      n: inRecord.length,
      pulled: status('pulled'),
      trading: status('trading'),
      quiet: status('quiet'),
      emptied: status('emptied'),
      stopped: status('stopped'),
      chainUnknown: inRecord.filter((p) => typeof p.walletMade !== 'boolean').length,
    },
    notCounted: {
      seenEmpty: {
        n: seen.length,
        apiReserveUsd: sum(seen.map((p) => p.atFlag?.reserveUsd)),
        vaultsRead: seen.filter((p) => Number.isFinite(p.chain?.solAtFlag)).length,
      },
      lpBurned: {
        n: burned.length,
        emptied: burned.filter((p) => p.status === 'emptied').length,
        trading: burned.filter((p) => p.status === 'trading').length,
      },
      coldStart: { n: left('coldStart').length },
      lpUnread: { n: left('lpUnread').length },
    },
    km: {
      n: km.n,
      events: km.events,
      table: TABLE_MIN.map((t) => ({ t, pulled: pulledBy(km, t), atRisk: atRisk(km, t) })),
      medianMin: medianMin(km),
      next30: NEXT_MIN.map((t) => ({ t, rate: nextRisk(km, t), atRisk: atRisk(km, t) })),
      curve: pulledCurve(km),
    },
    withLate: { n: late.n, medianMin: medianMin(late) },
    signers: signers(inRecord),
    outsideAdds: outsideAdds(inRecord),
    clusters: clusters(inRecord),
    ...typical(inRecord),
  };
}

const COLUMNS = ['pool', 'mint', 'symbol', 'creator', 'flaggedAt', 'counted', 'notCountedReason', 'status', 'pulledAt', 'minutesToPull', 'signedByCreator', 'solOut', 'shape', 'attribution'];
// On every row, so a saved file keeps it (the x-attribution header does not survive a download).
export const CSV_ATTRIBUTION = `${attributionLine()}; pulls read on Solana`;
// In replay the column and the x-attribution header also say the data is recorded, as the pages and JSON do.
export const REPLAY_NOTE = '; replay of recorded data, not live';

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

// A spreadsheet runs a cell that starts with = + - or @ as a formula, and a token symbol is anyone's text.
const text = (s) => (typeof s === 'string' && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s);

function cell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

// One row per flagged pool, oldest flag first. Times are UTC ISO. The last column is the attribution.
export function csv(pools, { replay = false } = {}) {
  const by = replay ? `${CSV_ATTRIBUTION}${REPLAY_NOTE}` : CSV_ATTRIBUTION;
  const rows = [...pools]
    .sort((a, b) => a.flaggedAt - b.flaggedAt || (a.pool < b.pool ? -1 : 1))
    .map((p) => {
      const pull = p.status === 'pulled' ? p.pull : null;
      const at = pullTime(p);
      return [
        p.pool, p.baseMint, text(p.symbol), p.chain?.creator, iso(p.flaggedAt), counted(p), notCountedReason(p), p.status,
        iso(at), at === null ? null : Math.round(((at - p.flaggedAt) / MIN) * 100) / 100,
        pull?.byCreator, pull?.solOut, pull?.shape, by,
      ];
    });
  return [COLUMNS, ...rows].map((r) => r.map(cell).join(',')).join('\n') + '\n';
}
