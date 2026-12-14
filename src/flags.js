// The token list for bots: /api/flags (JSON) and /api/flags.txt (mints only). Pure: built from the store.
import { ATTRIBUTION, attributionLine, toNum } from './util.js';
import { lpDownPct } from './chain.js';
import { creatorWithdrewBefore } from './creators.js';

export { ATTRIBUTION };

const RULE_DEFAULTS = { maxAgeHours: 72, minReserveUsd: 20000, minVolume24hUsd: 150000, minTurnoverPerDay: 20, minBuyerSellerRatio: 20, minTradesPerWallet: 25 };
const k = (usd) => `$${(usd / 1000).toLocaleString('en')}k`;

// The spotting rule as one sentence in plain words, from the thresholds in use (config.js), or the
// defaults. 'Holds' is the API's reserve in USD; 'the money in it' is the same reserve, for the rate a day.
export function ruleText(c = RULE_DEFAULTS) {
  const t = { ...RULE_DEFAULTS, ...c };
  return `A PumpSwap SOL pool up to ${t.maxAgeHours} h old is spotted when it holds at least ${k(t.minReserveUsd)}, has at least ${k(t.minVolume24hUsd)} of trades in 24 h ($30k if under 2 h old), trades at least ${t.minTurnoverPerDay} times the money in it a day (a pool under 1 h old counts as 1 h old for this rate), and in 24 h either at least 200 wallets bought with ${t.minBuyerSellerRatio} or more for each wallet that sold, or it had at least 1,000 trades at ${t.minTradesPerWallet} or more per wallet.`;
}

export const RULE = ruleText();

const DAY = 86_400_000;
const LP_DOWN_PCT = 5;
const WSOL = 'So11111111111111111111111111111111111111112';
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const finite = (x) => (Number.isFinite(x) ? x : null);
const list = (x) => (Array.isArray(x) ? x : []);

// The share of the LP mint supply at the flag withdrawn since, in percent rounded to 0.1 (negative after
// adds), from chain.js lpDownPct (a fraction): LP burnt since the flag lowers the supply but takes no SOL, so
// it does not count. Null without both reads. The API shows this figure everywhere.
export function lpDownPercent(p) {
  const f = lpDownPct(p);
  return f === null ? null : Math.round(f * 1000) / 10;
}

// updatedAt is the server time of a flag's last change (p.changedAt: status, reasons, the pull, a
// liquidity entry, or its creator's counts). Records written before changedAt existed fall back to the
// latest of the flag, the pull, a liq entry or follow-up (seen times where kept, else block times),
// emptied and stopped. ?since=<ms> keeps flags with updatedAt >= since: pass your last generatedAt and
// dedupe by pool and updatedAt.
export function updatedAt(p) {
  if (Number.isFinite(p.changedAt)) return p.changedAt;
  const times = [p.flaggedAt, p.pull?.seenAt ?? p.pull?.at, p.emptiedAt, p.stoppedAt];
  for (const l of list(p.liq)) times.push(l?.seenAt ?? l?.at);
  for (const f of list(p.pull?.followUps)) times.push(f?.at);
  const known = times.filter(Number.isFinite);
  return known.length ? Math.max(...known) : null;
}

// When a pulled or emptied pool ended (and, for a since poll, when a stopped one stopped). A pool already
// empty when first seen counts from its flag.
function endedAt(p, stops) {
  if (p.status === 'pulled') return p.pull?.at ?? p.pull?.seenAt ?? p.flaggedAt;
  if (p.status === 'emptied') return p.emptiedAt ?? p.flaggedAt;
  if (stops && p.status === 'stopped') return p.stoppedAt ?? p.flaggedAt;
  return null;
}

// Trading or quiet; with status=all also pools pulled or emptied in the last 24 h. A since poll gets every
// change, so a pool that ended or stopped in the last 24 h reaches a bot that polls without status=all.
function listed(p, now, statusAll, polled) {
  if (p.status === 'trading' || p.status === 'quiet') return true;
  const end = endedAt(p, polled);
  return (statusAll || polled) && Number.isFinite(end) && now - end <= DAY;
}

// The creators.js rule on the creator's latest read, this pool left out. A read that names its withdrawn
// pools says whether this is one of them. An older read does not: one made after this pool's pull counts
// the pull itself, so that one is taken off. A pool with no LP in supply at its flag whose pull time or LP
// history is not read yet (pulled with no time, chain.lpUnsettled) counts from its flag: a read after it
// may count it withdrawn.
function withdrewBefore(p, history) {
  const atFlag = (p.status === 'pulled' && p.seenEmpty) || !!p.chain?.lpUnsettled ? p.flaggedAt : null;
  const end = (p.status === 'pulled' ? p.pull?.at ?? p.pull?.seenAt : null) ?? atFlag;
  const poolWithdrawn = Number.isFinite(end) && Number.isFinite(history?.readAt) && history.readAt >= end;
  return creatorWithdrewBefore(history, { pool: p.pool, poolWithdrawn });
}

function reasons(p, history, lpDown) {
  const out = [];
  if (Number.isFinite(p.flaggedAt)) out.push('flagged');
  if (p.status === 'pulled') out.push('pulled');
  if (p.status === 'emptied') out.push('emptied');
  if (lpDown !== null && lpDown >= LP_DOWN_PCT) out.push('lp_down');
  if (p.lpBurned && !p.chain?.lpUnsettled) out.push('lp_burned'); // unsettled: no read shows a burn of the LP yet
  if (withdrewBefore(p, history)) out.push('creator_withdrew_before');
  return out;
}

// creators.json entries: a plain object (Creators.snapshot()) or a Map.
export function creatorEntry(creators, wallet) {
  if (!wallet || !creators) return null;
  if (creators instanceof Map) return creators.get(wallet) ?? null;
  return Object.hasOwn(creators, wallet) ? creators[wallet] : null;
}

// A pump.fun pool's creator is pump.fun's pool authority, not a wallet: no creator line for it.
export const creatorOf = (p) => (p.walletMade !== false && !p.chain?.canonical ? p.chain?.creator ?? null : null);

function flag(p, creators) {
  const creator = creatorOf(p);
  const history = creatorEntry(creators, creator);
  const lpDown = lpDownPercent(p);
  return {
    pool: p.pool,
    mint: p.baseMint ?? null,
    symbol: p.symbol ?? null,
    creator,
    reasons: reasons(p, history, lpDown),
    status: p.status,
    flaggedAt: finite(p.flaggedAt),
    pulledAt: finite(p.pull?.at),
    solNow: finite(p.chain?.solNow),
    lpDownPct: lpDown,
    creatorPools: finite(history?.made),
    creatorWithdrawn: finite(history?.withdrawn),
    updatedAt: updatedAt(p),
  };
}

// Flagged pools still trading or quiet; with statusAll also pools pulled or emptied in the last 24 h; with
// since, the flags changed since then, whatever their status.
export function flagsPayload(pools, { creators = {}, now = Date.now(), since = null, statusAll = false, mode = 'live', rule = RULE } = {}) {
  const after = toNum(since);
  const flags = pools
    .filter((p) => p && listed(p, now, statusAll, after !== null))
    .map((p) => flag(p, creators))
    .filter((f) => after === null || (f.updatedAt !== null && f.updatedAt >= after))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || (a.pool < b.pool ? -1 : 1));
  return { attribution: { ...ATTRIBUTION }, mode, generatedAt: now, rule, flags };
}

// A mint flags.txt lists: an address, and not wrapped SOL.
const listedMint = (f) => typeof f?.mint === 'string' && MINT.test(f.mint) && f.mint !== WSOL;

// How the first line names the pools that ended, in this order: a list polled with since or status=all
// also has pools that ended in the last 24 h.
const ENDED = { pulled: 'pulled', emptied: 'emptied by trades', stopped: 'no longer followed' };

// What the list holds, never what to do with it: 'tokens of spotted pools still trading', plus
// ', or pulled or emptied by trades in the last 24 h' when some listed mints are of pools that ended.
export function listTitle(flags) {
  const ended = new Set((flags || []).filter((f) => listedMint(f) && Object.hasOwn(ENDED, f?.status)).map((f) => f.status));
  const words = Object.keys(ENDED).filter((s) => ended.has(s)).map((s) => ENDED[s]);
  const or = words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;
  return `tokens of spotted pools still trading${or ? `, or ${or} in the last 24 h` : ''}`;
}

// Two header lines in every mode, so a reader can take every later line as a mint.
export function flagsText(payload) {
  const flags = payload.flags || [];
  const replay = payload.mode === 'replay' ? ' Replay of recorded data. Not live.' : '';
  const lines = [
    `# Liquidity Pull: ${listTitle(flags)}.${replay} ${attributionLine()}. Read on Solana. Not advice.`,
    `# generated ${new Date(payload.generatedAt).toISOString()}`,
  ];
  const mints = new Set(flags.filter(listedMint).map((f) => f.mint));
  return [...lines, ...mints].map((l) => `${l}\n`).join('');
}
