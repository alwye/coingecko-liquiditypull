// The check: what a pasted address is, read now on Solana and the Coingecko API.
// Every fact names its source (Solana, Coingecko API or Record) and its read time.
import { config } from './config.js';
import { counted, kaplanMeier, notCountedReason, rowsFor, rowRisk } from './record.js';
import { classifyLiquidityTx, classifyNewest, findPull, historyFromCreation } from './chain.js';
import { isWithdraw, lpHistory, lpState } from './lpstate.js';
import { poolRow, isSolPair, washReasons, turnover, walletPattern, volumeFloor } from './signals.js';
import { b58decode, decodePool, isAddress, isOnCurve, solVault, PUMP_AMM, WSOL } from './solana.js';
import { ATTRIBUTION, toNum, utcDay } from './util.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const SYSTEM = '11111111111111111111111111111111';
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
const PARSED = { encoding: 'jsonParsed', commitment: 'confirmed' };
const RAW = { encoding: 'base64', commitment: 'confirmed' };
const LANE = { lane: 'check', retries: 1 };
const TX = { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' };
const PULL_SIGS = 20; // the pull read: the LP mint's newest signatures
const PULL_TXS = 3; // and the newest of them, up to this many transactions
const KM_MS = 60_000;
const LATE = Symbol('late');
const EMPTY_SOL = 0.5;
const EMPTY_OF_PEAK = 0.05; // the record's rule (src/chain.js): under 5% of the peak since the flag is empty
const ONE_WALLET = 0.9;
// The source of a record pull v1 took from the API's liquidity events and that was never read on Solana.
const API_PULL = 'Coingecko API';

// The check's words: plain ones. A pool's LP tokens are its 'pool shares', its liquidity 'the money in the
// pool', its SOL vault 'the pool's SOL account'. PumpSwap is named 'PumpSwap, the exchange' the first time a
// check names it (PUMPSWAP).
export const STATUS_TEXT = {
  pulled: 'Pulled',
  emptied: 'Emptied',
  lp_burned: 'Pool shares burned',
  no_lp: 'No pool shares left',
  one_wallet: 'Its creator holds the pool shares',
  creator_part: 'Its creator holds some pool shares',
  no_pool: 'No PumpSwap pool',
  wallet: 'Wallet',
  not_supported: 'Not supported',
};
// creator_part when the creator holds none of the pool shares.
export const OTHER_HOLDERS = 'Pool shares held by other wallets';
export const PUMPSWAP = 'PumpSwap, the exchange';
const NOT_AVAILABLE = 'Not available';
// The source of a fact a replay would have to read now: nothing is read, so it has no read time.
export const NOT_READ = 'Not read in replay';

export const LINES = {
  badAddress: 'Not a Solana address.',
  tooMany: 'Too many checks from this address. Try again in a few minutes.',
  notSupported: `Not a token, a wallet or a pool on ${PUMPSWAP}.`,
  noPool: `The Coingecko API shows no pool for this token on ${PUMPSWAP}.`,
  budget: 'Coingecko part skipped: daily check budget used.',
  solanaDown: 'Not available: Solana could not be read just now.',
  replayChain: 'Not available: a replay reads nothing on Solana.',
  apiDown: 'Not available: the Coingecko API could not be read just now.',
  failed: 'Not available: the check could not finish just now.',
  busy: 'Too many checks are running. Try again in a few seconds.',
  noAccount: 'No account on Solana.',
  study: 'In 48 pulls studied on 6 Dec, half the pools were still trading 1.5 s before the pull, and the price in SOL was still rising.',
  repeatCreators: '615 of 623 recent pools of repeat creators were pulled, all by their creator, half of them within about 10 min of creation. Most were small (recorded study, 3 to 6 Dec).',
  noBaseRate: 'No base rate yet for pools like this.',
};

// The pool a replay's refusal offers to try: Adamtoshi's, pulled 7 Dec 2026 (the README starts there).
export const REPLAY_EXAMPLE = 'gccDVggCUZCDF2fVaU7YbVgUz6z2KWAX4nExj7hS8aS';

// The replay's answer for an address it does not have: what it can check, a recorded pool to try (when the
// recording has it) and what a check of any address needs.
export function replayLine(pools, example = null) {
  const scope = `It checks only the ${int(pools)} ${plural(pools, 'pool', 'pools')} in the recording, their tokens and their creators.`;
  const tryOne = example ? ` Try a pulled one: ${example.symbol || short(example.address)}.` : '';
  return `Not in this replay. ${scope}${tryOne} A live check of any address needs your own Coingecko API key: see Run it in the README.`;
}

// statusText and sentence of a pool the record still followed when the recording ended: a replay reads
// nothing on Solana, so status stays null, but the record shows it was not pulled by then.
export function replayOpen(recordStatus, end) {
  const when = `${date(end)} ${new Date(end).toISOString().slice(11, 16)} UTC`;
  const holders = 'Who holds its pool shares is not in the recording.';
  if (recordStatus === 'trading') return { statusText: 'Trading when the recording ended', sentence: `Still trading at ${when}, when the recording ends. ${holders}` };
  if (recordStatus === 'quiet') return { statusText: 'Quiet when the recording ended', sentence: `Still followed at ${when}, when the recording ends, with no trade for an hour. ${holders}` };
  return null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const clean = (s, max) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim().slice(0, max) || null;
const int = (n) => Math.round(n).toLocaleString('en');
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const plural = (n, one, many) => (n === 1 ? one : many);
const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const times = (x) => (x < 9.95 ? x.toFixed(1) : int(x));
const date = (ms) => `${new Date(ms).getUTCDate()} ${MONTHS[new Date(ms).getUTCMonth()]}`;

// '14:09 UTC' on the day of now, else '7 Dec 02:33 UTC'. In a replay always with the day: now is the end of
// the recording, not the reader's today.
function clock(ms, now, secs = false, replay = false) {
  const t = new Date(ms).toISOString().slice(11, secs ? 19 : 16);
  return !replay && utcDay(ms) === utcDay(now) ? `${t} UTC` : `${date(ms)} ${t} UTC`;
}

// 'Made 14:09 UTC, 27 minutes ago.' live; in a replay the clock stopped days ago, so no 'ago': '7 Dec 02:33 UTC'.
function whenAgo(ms, now, replay) {
  return replay ? clock(ms, now, false, true) : `${clock(ms, now)}, ${ago(ms, now)}`;
}

export function ago(ms, now) {
  const m = Math.max(0, Math.round((now - ms) / MIN));
  if (m < 90) return `${m} ${plural(m, 'minute', 'minutes')} ago`;
  if (m < 48 * 60) return `${(m / 60).toFixed(1)} hours ago`;
  return `${Math.floor(m / 1440)} days ago`; // whole days: 5.5 days is 5 days ago
}

function usd(x) {
  if (!Number.isFinite(x)) return 'not available';
  if (x >= 1e6) return `$${(x / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(x < 1e5 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `$${Math.round(x)}`;
}

// Rounded at each step's own precision first, so 999.97 is '1,000 SOL' and 9.996 is '10 SOL'. Under 0.01
// it says 'under 0.01 SOL', as the pages do.
export function sol(x) {
  if (x === 0) return '0 SOL';
  if (x < 0.01) return 'under 0.01 SOL';
  if (x < 9.995) return `${x.toFixed(2)} SOL`;
  if (x < 999.95) return `${x.toFixed(1).replace(/\.0$/, '')} SOL`;
  return `${int(x)} SOL`;
}

// Never rounds up to 100% or down to 0%; 0.29 is 29%, not the 28% that floor(0.29 * 100) gives.
export function percent(x) {
  if (x >= 1) return '100%';
  if (x >= 0.99) return `${(Math.floor(x * 1000 + 1e-9) / 10).toFixed(1)}%`;
  if (x >= 0.01) return `${Math.round(x * 100)}%`;
  return x > 0 ? 'under 1%' : '0%';
}

// What getAccountInfo (jsonParsed) says the address is.
export function kindOf(acc) {
  if (!acc) return 'wallet';
  if (acc.owner === SYSTEM) return acc.space > 0 ? 'not_supported' : 'wallet';
  if (acc.owner === PUMP_AMM) return 'pool';
  if (TOKEN_PROGRAMS.includes(acc.owner) && acc.data?.parsed?.type === 'mint') return 'mint';
  return 'not_supported';
}

function decodeAccount(acc) {
  if (acc?.owner !== PUMP_AMM || !Array.isArray(acc.data) || acc.data[1] !== 'base64') return null;
  try {
    return decodePool(Buffer.from(acc.data[0], 'base64'));
  } catch {
    return null;
  }
}

// Liquidity status from the chain. Null when the reads needed for it are missing. For a wallet-made pool
// with no LP tokens in supply, withdrawn says what the LP did (lpstate.js): true, withdrawn (lp_supply back to
// the locked 100 units, its history, or the record's pull), so SOL sent in since does not matter; false, burnt
// (a lock, emptied only by trading); null, not known: 'no_lp', never 'pulled' on the SOL alone.
// A record pool is empty as the record counts it: under 5% of its peak SOL since the flag (peakSol), and
// under 0.5 SOL for any pool. When SOL is not read now (a replay, a failed read), the record's ended status
// (recorded: 'pulled' or 'emptied') stands; a read that contradicts it wins.
// A wallet pool whose LP is burnt is emptied only when it once held more than that bar: its peak since the
// flag, the most SOL its LP transactions read show in the vault (heldSol), or the record's emptied. One made
// with less SOL and never filled is LP burned. pump.fun pools have no such test.
export function statusOf({ walletMade, canonical, lpSupply, sol: s, creatorShare, withdrawn = null, peakSol = null, heldSol = null, recorded = null }) {
  const known = Number.isFinite(s);
  const empty = Math.max(EMPTY_SOL, Number.isFinite(peakSol) ? EMPTY_OF_PEAK * peakSol : 0);
  if (walletMade && lpSupply === 0) {
    if (withdrawn === true) return 'pulled';
    if (withdrawn === false) {
      const held = Math.max(-Infinity, ...[peakSol, heldSol].filter(Number.isFinite));
      if (known) return s < empty && (held > empty || recorded === 'emptied') ? 'emptied' : 'lp_burned';
      return recorded === 'emptied' ? 'emptied' : 'lp_burned'; // a record pull is contradicted by the burn read
    }
    if (!known && (recorded === 'pulled' || recorded === 'emptied')) return recorded;
    return 'no_lp';
  }
  if (known && s < empty && (canonical || lpSupply > 0)) return 'emptied';
  if (!known && (recorded === 'pulled' || recorded === 'emptied')) return recorded;
  if (canonical || lpSupply === 0) return 'lp_burned';
  if (lpSupply > 0 && Number.isFinite(creatorShare)) return creatorShare >= ONE_WALLET ? 'one_wallet' : 'creator_part';
  return null;
}

const recordStatus = (p) => (p?.status === 'pulled' ? 'pulled' : p?.status === 'emptied' ? 'emptied' : p?.lpBurned ? 'lp_burned' : null);

const included = (res) => new Map((res?.included || []).map((i) => [i.id, i.attributes || {}]));

function apiRow(p, inc) {
  const r = poolRow(p, inc);
  return { ...r, tokenName: clean(inc.get(p?.relationships?.base_token?.data?.id)?.name, 80) };
}

// The SOL-paired PumpSwap pool of a token with the highest 24 h volume, from tokens/{mint}/pools.
// Wrapped SOL has none: it is the SOL side of every pool.
export function pickPool(res, mint) {
  const inc = included(res);
  const paired = (r) => (r.baseMint === mint && r.quoteMint === WSOL) || (r.quoteMint === mint && r.baseMint === WSOL);
  const rows = (res?.data || []).map((p) => apiRow(p, inc)).filter((r) => r.dex === 'pumpswap' && paired(r));
  return rows.sort((a, b) => (b.vol.h24 ?? 0) - (a.vol.h24 ?? 0))[0] || null;
}

// The API values the record kept at its last read, shaped like a poolRow.
function recordRow(p) {
  const l = p.last;
  if (!l) return null;
  return {
    pool: p.pool, dex: 'pumpswap', baseMint: p.baseMint, quoteMint: WSOL, symbol: p.symbol, createdAt: p.createdAt,
    reserveUsd: toNum(l.reserveUsd),
    vol: { h1: toNum(l.volH1), h24: toNum(l.volH24) },
    tx: { h24: { buys: toNum(l.buys24h) ?? 0, sells: toNum(l.sells24h) ?? 0, buyers: toNum(l.buyers24h) ?? 0, sellers: toNum(l.sellers24h) ?? 0, traders: toNum(l.traders24h) } },
    noTradeCounts: toNum(l.buys24h) === null && toNum(l.sells24h) === null,
  };
}

// '$1.3k is under $20k'; in whole dollars when the short forms read the same ('$19,962 is under $20,000'),
// so a value just under a floor never reads as the floor. The value is cut to the dollar, not rounded up.
export function under(value, floor) {
  const [a, b] = usdPair(value, floor);
  return `${a} is under ${b}`;
}

function usdPair(value, floor) {
  const [a, b] = [usd(value), usd(floor)];
  return a !== b ? [a, b] : [`$${int(Math.floor(value))}`, `$${int(floor)}`];
}

// The API's and the record's reasons (src/signals.js washReasons) in the check's words: 'traded 11 times its
// liquidity in 32 minutes' is '11 times the money in the pool traded in 32 minutes'.
export function plainReason(s) {
  return String(s).replace(/^traded ([\d.,]+) times its (?:liquidity|size)\b/, '$1 times the money in the pool traded');
}

const young = (r, at) => Number.isFinite(r?.createdAt) && r.createdAt > 0 && at - r.createdAt < 24 * HOUR;

function floorMisses(r, at) {
  const out = [];
  if (r.dex !== 'pumpswap') out.push('not a pool on PumpSwap');
  if (!isSolPair(r)) out.push('it does not trade against SOL');
  if (!(r.reserveUsd >= config.minReserveUsd)) out.push(`the money in the pool is ${usdPair(r.reserveUsd ?? 0, config.minReserveUsd).join(', under ')}`);
  const ageH = r.createdAt ? (at - r.createdAt) / HOUR : null;
  if (ageH !== null && ageH > config.maxAgeHours) out.push(`made ${int(ageH)} hours ago, over the ${config.maxAgeHours} hours the app looks at`);
  const floor = volumeFloor(r, at);
  if (!((r.vol.h24 ?? 0) >= floor)) out.push(`${usdPair(r.vol.h24 ?? 0, floor).join(` traded ${young(r, at) ? 'so far' : 'in 24 hours'}, under `)}`);
  return out;
}

// Rounded first, so the word agrees with the number shown.
export function perWallet(tradesPerWallet) {
  const n = Math.round(tradesPerWallet);
  return `${int(n)} ${plural(n, 'trade', 'trades')} per wallet`;
}

function noWash(r, at) {
  const day = turnover(r, at).day;
  if (day === null) return 'no figure for the money in the pool to compare the trading with';
  if (day < config.minTurnoverPerDay) return `${times(day)} times the money in the pool traded a day, under ${config.minTurnoverPerDay}`;
  const w = walletPattern(r);
  if (r.noTradeCounts) return `${int(w.buyers)} wallets bought and ${int(w.sellers)} sold; the record keeps no trade counts to test for bots`;
  const trades = w.trades > 0 ? `, ${perWallet(w.tradesPerWallet)}` : '';
  return `no bot-like pattern: ${int(w.buyers)} wallets bought and ${int(w.sellers)} sold${trades}`;
}

// Whether the pool is busy as the scan spots one (its floors and bot-like pattern) on one API row, read at
// `at`: met true is busy. Stored record values keep no trade counts, so when only the wallet pattern misses,
// the trades-per-wallet test cannot run: met is null, not known. The text names when: now, or for stored
// values, which can be hours older than the check, the app's last look ('Busy by the API's figures at the app's last look
// (03:05 UTC): ...').
export function flagRule(r, at, now, stored = false, replay = false) {
  if (!r) return { met: null, text: stored ? "Not known at the app's last look: the record has no Coingecko API figures for it." : 'Not known now: no Coingecko API figures.', reasons: [], at: null };
  const when = stored ? ` at the app's last look (${clock(at, now, false, replay)})` : ' now';
  const why = floorMisses(r, at);
  const wash = washReasons(r, at)?.map(plainReason) ?? null;
  const unknown = !wash && !why.length && r.noTradeCounts && turnover(r, at).day >= config.minTurnoverPerDay;
  if (!wash) why.push(noWash(r, at));
  const met = unknown ? null : why.length === 0;
  const reasons = met ? wash : why;
  // Stored figures can come from a look after the pull: name the API's figures, not the pool's state now.
  const word = met === null ? 'Not known' : met ? (stored ? "Busy by the API's figures" : 'Busy') : (stored ? "Not busy by the API's figures" : 'Not busy');
  return { met, text: `${word}${when}: ${reasons.join('; ')}.`, reasons, at };
}

function readLp(res, info) {
  const [mint, vault] = res?.value || [];
  let s = null;
  if (info.solVault && vault === null) s = 0; // closed account: nothing left
  else if (info.solVault && vault?.data?.parsed?.info?.mint === WSOL) s = toNum(vault.data.parsed.info.tokenAmount?.uiAmountString);
  return { supply: toNum(mint?.data?.parsed?.info?.supply), sol: s };
}

const lpHeld = (res) => (res?.value || []).reduce((s, a) => s + (toNum(a?.account?.data?.parsed?.info?.tokenAmount?.amount) ?? 0), 0);

// The record's last watch read. Without its read time it is not used: every fact carries one.
function recordLp(p) {
  const c = p?.chain;
  if (!Number.isFinite(c?.solAt) || (!Number.isFinite(c.lpSupplyNow) && !Number.isFinite(c.solNow))) return null;
  return { supply: toNum(c.lpSupplyNow), sol: toNum(c.solNow), at: c.solAt, source: 'Record' };
}

// '24 min after it was spotted'; from 90 min on in hours: '9.6 hours before it was spotted'.
function fromFlag(at, flaggedAt) {
  const m = Math.round(Math.abs(at - flaggedAt) / MIN);
  return `${m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} hours`} ${at >= flaggedAt ? 'after' : 'before'} it was spotted`;
}

function pullSentence(pull, flaggedAt, now, replay = false) {
  const who = pull.byCreator === true ? ' by the wallet that made the pool' : pull.byCreator === false ? ' by a wallet other than the one that made the pool' : '';
  const shape = { withdraw: ' in one transaction', 'withdraw + sell': ' in one transaction that also swapped tokens', 'in steps': ' in steps' }[pull.shape] ?? '';
  const tail = [];
  if (Number.isFinite(pull.solOut)) tail.push(`${sol(pull.solOut)} out${shape}`);
  if (Number.isFinite(flaggedAt)) tail.push(fromFlag(pull.at, flaggedAt));
  const s = `Pulled at ${clock(pull.at, now, true, replay)}${who}${tail.length ? `: ${tail.join(', ')}` : ''}.`;
  // In a replay nothing more is read: not 'yet'.
  return pull.byCreator === true || pull.byCreator === false ? s : `${s} Signer not read${replay ? '' : ' yet'}.`;
}

// A pull v1 found in the API's liquidity events, never read on Solana: the withdrawal is what Solana shows
// (or what the record has); only the time comes from the API, and nothing is said of its signer or SOL.
function apiPullSentence(s) {
  const lead = s.supply === 0 ? 'The money in the pool was withdrawn: no pool shares are left.' : 'The record has this pool as pulled.';
  const flaggedAt = s.record?.flaggedAt;
  const when = Number.isFinite(flaggedAt) ? `, ${fromFlag(s.pull.at, flaggedAt)}` : '';
  return `${lead} The Coingecko API's list of money put in and taken out shows a withdrawal at ${clock(s.pull.at, s.now, true, s.replay)}${when} (found before the app's 10 s watch started, not read on Solana).`;
}

// What the LP history adds to a pulled or burned pool's sentence: the share burnt, or withdrawn, when both
// happened. lp: lpstate.js lpState(). From a history from the creation (lp.whole) withdrawnShare counts the
// creator's withdraws and what other wallets withdrew beyond what they deposited, so the burnt share is the
// LP burnt over those and the burn: exact. From a partial history it counts only the creator's withdraws seen,
// so the burnt share is an upper bound ('At most'), whoever else withdrew.
function lpSplit(status, lp) {
  if (!(lp?.burnt > 0) || !Number.isFinite(lp.withdrawnShare) || !(lp.withdrawnShare > 0)) return '';
  if (status === 'pulled') {
    const b = 1 - lp.withdrawnShare;
    const most = lp.whole ? '' : 'At most ';
    return b < 0.01 ? ' Under 1% of the pool shares were burned and the rest withdrawn.' : ` ${most ? `${most}${percent(b)}` : upper(percent(b))} of the pool shares were burned and the rest withdrawn.`;
  }
  return lp.withdrawnShare >= 0.01 ? ` ${upper(percent(lp.withdrawnShare))} of the pool shares were withdrawn and the rest burned.` : '';
}

export function sentence(status, s) {
  const burned = s.canonical || s.supply === 0;
  if (status === 'pulled') {
    const split = lpSplit(status, s.lp);
    if (s.pull?.source === API_PULL) return apiPullSentence(s);
    if (s.pull) return `${pullSentence(s.pull, s.record?.flaggedAt, s.now, s.replay)}${split}`;
    return `The money in the pool was withdrawn: no pool shares are left${Number.isFinite(s.sol) ? ` and the pool holds ${sol(s.sol)}` : ''}.${split}`;
  }
  if (status === 'emptied') {
    if (!Number.isFinite(s.sol)) return `The record shows the pool emptied${s.record?.emptiedAt ? ` at ${clock(s.record.emptiedAt, s.now, false, s.replay)}` : ''}.`;
    // 'Only under 0.01 SOL' reads badly: under 0.01 SOL the sentence starts with the amount.
    const left = s.sol > 0 && s.sol < 0.01 ? `${upper(sol(s.sol))} is` : `Only ${sol(s.sol)} is`;
    if (!burned) return `${left} left in the pool, and not all its pool shares were withdrawn.`;
    // Outside the record a wallet pool has no peak: its LP transactions show it held more SOL, not how the SOL
    // left (a withdraw before the burn can have taken some), so no word on how. Nor for a record pool with a
    // withdraw since its flag: that took SOL out too.
    const withdrewSince = (s.record?.liq || []).some((e) => isWithdraw(e) && e.at >= s.record.flaggedAt);
    const traded = s.canonical || (Number.isFinite(s.record?.chain?.peakSol) && !withdrewSince) ? ': trading took its SOL out' : '';
    return `Its pool shares are burned and ${left.charAt(0).toLowerCase()}${left.slice(1)} left in the pool${traded}.${lpSplit('lp_burned', s.lp)}`;
  }
  if (status === 'lp_burned') {
    // Anyone can deposit into a pump.fun pool and get pool shares that withdraw their part.
    return s.supply > 0
      ? 'pump.fun burned its pool shares, but money was put in since and some new pool shares are held: their holders can withdraw their part. Trading can still empty the pool.'
      : `Its pool shares are burned, so no one can withdraw the money in the pool. Trading can still empty it.${lpSplit(status, s.lp)}`;
  }
  if (status === 'no_lp') {
    // lpTx: what the LP mint's newest transactions showed (Checker.lpOf): 'failed' (not read), 'none' (the RPC
    // returned none), 'burn' (a burn among them) or 'read' (no burn among them). lp_supply alone shows LP
    // burnt only when it was read after the LP mint: a withdraw between the two reads looks the same, so a
    // burn is named only when a transaction shows one.
    const cannot = 'so a withdrawal cannot be told from a burn of the pool shares.';
    if (!Number.isFinite(s.lp?.burnt)) {
      const why = s.replay ? 'A replay reads nothing on Solana' : 'The pool account could not be read just now';
      return `No pool shares are left. ${why}, ${cannot}`;
    }
    if (s.lpTx === 'burn') return 'No pool shares are left, and some were burned. The pool share transactions read do not show whether the rest was withdrawn or burned.';
    if (s.lpTx === 'none') return `No pool shares are left. Solana returned none of its pool share transactions, ${cannot}`;
    if (s.lpTx === 'read') return 'No pool shares are left. The pool share transactions read do not show whether the money was withdrawn or the pool shares burned.';
    return `No pool shares are left. Its pool share transactions could not be read just now, ${cannot}`;
  }
  if (status === 'one_wallet') return `The wallet that made this pool holds ${percent(s.share)} of its pool shares and can withdraw ${s.share >= 1 ? 'all the money in it' : 'that part of the money in it'} at any time.`;
  if (status === 'creator_part') {
    if (s.share === 0) return 'The wallet that made this pool holds none of its pool shares. Who holds the rest was not read.';
    return `The wallet that made this pool holds ${percent(s.share)} of its pool shares. Who holds the rest was not read.`;
  }
  return s.why;
}

// The wallet's PumpSwap pools on Solana (src/creators.js): PumpSwap pools only. A pool whose LP is withdrawn
// (lpstate.js: lp_supply back to the 100 locked units, or 95% of the LP withdrawn) is pulled, as the record
// counts a pull: the SOL was taken out. It names no signer: the history read does not read one. self: the
// checked address is this wallet, whose check leads with its pools on the board (inRecordText), so this is the
// wider count ('In all, it made 104 pools on PumpSwap, the exchange. All 104 were pulled.'); else it made the
// checked pool ('Its creator made 6 ...'). The first line of a check that names PumpSwap says what it is.
function historyText(h, self) {
  const who = self ? 'In all, it' : 'Its creator';
  if (!h) return `Pools made by ${self ? 'this wallet' : 'its creator'}: not available.`;
  if (!h.made) return `${who} made no pools on ${PUMPSWAP}.`;
  const [n, w] = [h.made, h.withdrawn];
  // No known pull while some are unclear: no 'none are pulled', which the unclear line would contradict.
  const pulled = n === 1 ? (w ? 'It was pulled.' : h.unclear > 0 ? '' : 'It is not pulled.')
    : w === n ? `All ${int(n)} were pulled.` : w > 0 ? `${int(w)} ${plural(w, 'was', 'were')} pulled.` : h.unclear > 0 ? '' : 'None are pulled.';
  const out = [`${who} made ${int(n)} ${plural(n, 'pool', 'pools')} on ${PUMPSWAP}.${pulled ? ` ${pulled}` : ''}`];
  if (h.burned > 0) out.push(`${int(h.burned)} ${plural(h.burned, 'has its', 'have their')} pool shares burned.`);
  if (h.unclear > 0) out.push(`${int(h.unclear)} ${plural(h.unclear, 'has', 'have')} no pool shares left and some were burned; whether ${plural(h.unclear, 'it was', 'they were')} pulled is not known yet.`);
  return out.join(' ');
}

// The creator's counts with this pool as the check found it: a read that left it unclear (lpstate.js)
// counts it as withdrawn or burned when the check's own reads settled it.
function withOwn(h, address, lp) {
  const state = lp?.state;
  if (!h || !(h.unclear > 0) || !h.unclearPools?.includes(address) || (state !== 'withdrawn' && state !== 'burned')) return h;
  return { ...h, unclear: h.unclear - 1, [state]: (h[state] ?? 0) + 1, unclearPools: h.unclearPools.filter((x) => x !== address) };
}

// Why some of a wallet's spotted pools are left out of the board's counts (src/record.js notCountedReason),
// for one pool and for several.
const LEFT_OUT = {
  seenEmpty: ['was already empty when first seen', 'were already empty when first seen'],
  lpUnread: ['waits for a read of its pool share history', 'wait for a read of their pool share history'],
  lpBurned: ['has burned pool shares', 'have burned pool shares'],
  coldStart: ['was spotted late', 'were spotted late'],
};

// 'a, b and c'
const listed = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

// How many of n pools were pulled, after 'made n of ...'.
function pulledOf(n, pulled) {
  if (n === 1) return pulled ? 'It was pulled.' : 'It is not pulled.';
  return pulled === n ? `All ${int(n)} were pulled.` : pulled > 0 ? `${int(pulled)} ${plural(pulled, 'was', 'were')} pulled.` : 'None are pulled.';
}

// The wallet's pools on the board (src/record.js counted), then the record's other pools from it and why the
// board leaves them out, so this count and the board's agree: 'This wallet made 31 of the board's 1,905
// pools. All 31 were pulled. 1 more was spotted late, so the board leaves it out.' self: the checked address
// is this wallet; else own is the checked pool, whose own 'leaves this pool out' fact already says why when
// it is the only one. board: how many pools the board has, when known.
export function inRecordText(mine, self = true, own = null, board = null) {
  const who = self ? 'This wallet' : 'Its creator';
  const of = `the board's${Number.isFinite(board) ? ` ${int(board)}` : ''} ${plural(board, 'pool', 'pools')}`;
  const on = mine.filter(counted);
  const c = on.length;
  const head = c ? `${who} made ${int(c)} of ${of}. ${pulledOf(c, on.filter((p) => p.status === 'pulled').length)}` : `${who} made none of ${of}.`;
  const out = mine.filter((p) => !counted(p));
  if (!out.length || (!self && mine.length === 1 && mine[0].pool === own)) return head;
  const k = out.length;
  const why = new Map();
  for (const p of out) why.set(notCountedReason(p), (why.get(notCountedReason(p)) ?? 0) + 1);
  const them = k === 1 ? 'it' : 'them';
  // None on the board: the pools the app spotted from it, and whether they were pulled.
  const spotted = c ? '' : `The app spotted ${int(k)} ${plural(k, 'pool', 'pools')} from ${self ? 'it' : 'its creator'}. ${pulledOf(k, out.filter((p) => p.status === 'pulled').length)} `;
  if (why.size === 1) {
    const [reason] = why.keys();
    const who2 = c ? `${int(k)} more` : k === 1 ? 'It' : `All ${int(k)}`;
    return `${head} ${spotted}${who2} ${LEFT_OUT[reason][k === 1 ? 0 : 1]}, so the board leaves ${them} out.`;
  }
  const reasons = listed([...why].map(([r, m]) => `${int(m)} ${LEFT_OUT[r][m === 1 ? 0 : 1]}`));
  return `${head} ${spotted}${c ? `${int(k)} more are left out of the board` : 'The board leaves them out'}: ${reasons}.`;
}

// The wallet's pools on the list for bots: /api/flags lists only pools still trading or quiet (src/flags.js
// listed), so a wallet whose pools all ended gets no line. Null then.
export function botListText(mine, replay = false) {
  const k = mine.filter((p) => p.status === 'trading' || p.status === 'quiet').length;
  if (!k) return null;
  const still = `still trading${replay ? ' when the recording ended' : ''}`;
  return k === 1 ? `Its pool ${still} is on the list for bots: /api/flags.` : `Its ${int(k)} pools ${still} are on the list for bots: /api/flags.`;
}

// In src/record.js notCountedReason order.
function notCountedText(p) {
  if (p.seenEmpty) return 'it was already empty on Solana when first seen';
  if (p.chain?.lpUnsettled) return `no pool shares were left when it was spotted and some were burned; their history ${p.chain.lpUnsettled.gaveUpAt != null ? 'could not be read' : 'is not read yet'}`;
  if (p.walletMade === false) return 'pump.fun made it and burned its pool shares';
  if (p.lpBurned) return 'its pool shares are burned';
  if (p.coldStart) return 'it was spotted late';
  return 'its creator was not read on Solana';
}

export function volumeText(r, at) {
  const v = r.vol.h24;
  if (!Number.isFinite(v)) return 'Volume: not available.';
  const day = turnover(r, at).day;
  // Under $100 of liquidity (a pulled pool) the ratio means nothing. Under 1 h old at the read the rule counts
  // the pool as 1 h old, so its rate a day is not its volume scaled to a day: none is given, and the flag line
  // gives the turnover over its real age.
  const underHour = Number.isFinite(r.createdAt) && at - r.createdAt < HOUR;
  const rate = Number.isFinite(day) && r.reserveUsd >= 100 && !underHour ? `, ${times(day)} times the money in the pool a day` : '';
  return `${young(r, at) ? 'Volume so far' : 'Volume in 24 hours'}: ${usd(v)}${rate}.`;
}

// 'Since 6 Dec 04:52 UTC, half of the 1,905 spotted pools were pulled within 40 min of being spotted.' The
// middle of the record's pull times (Kaplan-Meier, pools still trading counted as not pulled yet), in the
// board's words: under a minute is 'within a minute'.
export function recordLine(stats) {
  const since = Number.isFinite(stats.from) ? `Since ${date(stats.from)} ${new Date(stats.from).toISOString().slice(11, 16)} UTC` : 'In this record';
  const { n, medianMin } = stats.km;
  const pools = `${int(n)} spotted ${plural(n, 'pool', 'pools')}`;
  if (medianMin === null) return `${since}, fewer than half of the ${pools} have been pulled so far.`;
  const m = Math.max(1, Math.ceil(medianMin)); // a bound: rounded up
  return `${since}, half of the ${pools} were pulled within ${m === 1 ? 'a minute' : `${m} min`} of being spotted.`;
}

// Of record pools still trading this pool's own time after their flag, the share pulled in the next 30 min.
export function riskLine(km, minutes) {
  if (!km || !(minutes >= 0)) return null;
  const m = Math.floor(minutes);
  const r = rowRisk(km, minutes);
  if (!r) return `Fewer than 10 spotted pools were still trading ${int(m)} min after being spotted, so no rate is shown.`;
  const pools = `${int(r.atRisk)} spotted ${plural(r.atRisk, 'pool', 'pools')}`;
  if (m === 0) return `Of all ${pools}, ${percent(r.rate)} were pulled within 30 min of being spotted. An average, not a forecast.`;
  return `Of the ${pools} still trading ${int(m)} min after being spotted, ${percent(r.rate)} were pulled in the next 30 min. An average, not a forecast.`;
}

function boxFor(s, stats, km) {
  // Burned LP tokens: no one can pull the pool, so the pull figures do not apply to it.
  if (s.status === 'lp_burned') return { kind: 'none', lines: [LINES.noBaseRate] };
  // No LP tokens left (withdrawn or burnt, not known which): the pool cannot be pulled from now on either.
  const ended = s.status === 'pulled' || s.status === 'emptied' || s.status === 'no_lp';
  if (s.walletMade !== false && (s.record || s.rule?.met) && stats?.km) {
    const live = s.record && !ended && (s.record.status === 'trading' || s.record.status === 'quiet');
    const lines = [recordLine(stats), live ? riskLine(km, (s.now - s.record.flaggedAt) / MIN) : null, ended ? null : LINES.study];
    return { kind: 'flagged', lines: lines.filter(Boolean) };
  }
  const own = s.status === 'pulled' ? 1 : 0;
  if (s.walletMade && s.history && s.history.withdrawn - own > 0) return { kind: 'creator_history', lines: [LINES.repeatCreators] };
  return { kind: 'none', lines: [LINES.noBaseRate] };
}

function base(address, now, mode) {
  return {
    attribution: ATTRIBUTION, mode, address, kind: null, status: null, statusText: NOT_AVAILABLE, sentence: null,
    flagRule: null, facts: [], token: null, pool: null, creator: null, inRecord: null, pull: null,
    box: { kind: 'none', lines: [] }, wallet: null, notes: [], credits: 0, checkedAt: now,
  };
}

// One window per IPv4 address and per IPv6 /64: one client usually holds a whole /64.
export function ipKey(ip) {
  const s = String(ip ?? '').trim().toLowerCase();
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.exec(s);
  if (v4) return v4[1];
  if (!s.includes(':')) return s;
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

const unavailable = (out, why) => ({ ...out, status: null, statusText: NOT_AVAILABLE, sentence: why });
const withStatus = (out, status, text) => ({ ...out, status, statusText: STATUS_TEXT[status], sentence: text });

// The day's credits in memory, for tests and scripts. The server passes cg.js checkLedger, kept in usage.json.
function memoryLedger() {
  let u = { day: null, credits: 0 };
  return { get: () => ({ ...u }), set: (x) => { u = { ...x }; } };
}

// The pull among the LP mint's latest transactions (given newest first), by the record's rule (chain.js
// findPull): classified with the supply before each, from the supply now back. anchor: {flaggedAt, peakSol}
// of a record pool, so removes before its flag do not count.
export function pullFrom(txs, info, supplyNow, anchor = {}) {
  const pool = { creator: info.creator, lpMint: info.lpMint, solVault: info.solVault };
  let after = Number.isFinite(supplyNow) ? supplyNow : 0;
  const entries = [];
  for (const tx of txs) {
    const e = classifyLiquidityTx(tx, pool, null);
    if (!e) continue;
    const before = after - e.lpDelta;
    entries.push(classifyLiquidityTx(tx, pool, before));
    after = before;
  }
  const x = findPull(entries, anchor);
  return x && { at: x.at, sig: x.sig, signers: x.signers, feePayer: x.feePayer, byCreator: x.byCreator, solOut: x.solOut, lpShare: x.lpShare, shape: x.shape, followUps: x.followUps };
}

// One Checker per server. Each check: a per-IP window, a 60 s answer cache, at most maxRunning checks
// at once with maxWaiting more in line, and the Coingecko calls inside the day's check credits.
export class Checker {
  constructor({
    rpc, cg, store, creatorHistory = null, enqueueCreator = null, recordStats = null, recordKm = null, ledger = null,
    now = Date.now, limitNow = now, cacheMs = 60_000, perIp = 20, perIpWindowMs = 600_000, creditsPerDay = 500,
    maxRunning = 4, maxWaiting = 16, historyMs = 4_000, mode = 'live',
  } = {}) {
    Object.assign(this, {
      rpc, cg, store, creatorHistory, enqueueCreator, recordStats, recordKm, now, limitNow, cacheMs, perIp, perIpWindowMs,
      creditsPerDay, maxRunning, maxWaiting, historyMs, mode,
    });
    this.ledger = ledger ?? memoryLedger();
    this.cache = new Map();
    this.hits = new Map();
    this.running = 0;
    this.line = [];
    this.kmCache = null;
  }

  async check(address, ip) {
    const a = typeof address === 'string' ? address.trim() : '';
    if (!isAddress(a)) return { error: 'bad_address', message: LINES.badAddress };
    const now = this.now();
    const key = ipKey(ip);
    const t = this.limitNow();
    if (!this.allow(key, t)) return { error: 'rate_limited', message: LINES.tooMany, retryAfter: this.retryAfter(key, t) };
    const hit = this.cache.get(a);
    // A cache hit costs nothing and gets its own copy.
    if (hit && now - hit.at < this.cacheMs) return { ...structuredClone(await hit.result), credits: 0 };
    if (this.running >= this.maxRunning && this.line.length >= this.maxWaiting) {
      this.unhit(key, t);
      return { error: 'busy', message: LINES.busy };
    }
    const result = this.turn(() => this.run(a, now)).catch(() => {
      if (this.cache.get(a)?.result === result) this.cache.delete(a);
      return unavailable(base(a, now, this.mode), LINES.failed);
    });
    this.cache.set(a, { at: now, result });
    this.prune(now, t);
    return result;
  }

  async turn(fn) {
    if (this.running >= this.maxRunning) await new Promise((r) => this.line.push(r));
    else this.running++;
    try {
      return await fn();
    } finally {
      const next = this.line.shift();
      if (next) next();
      else this.running--;
    }
  }

  // A sliding window of accepted checks per IP. With no limit (perIp Infinity: the replay) no window is kept.
  allow(ip, t) {
    if (this.perIp === Infinity) return true;
    const recent = (this.hits.get(ip) || []).filter((x) => t - x < this.perIpWindowMs);
    const ok = recent.length < this.perIp;
    if (ok) recent.push(t);
    this.hits.set(ip, recent);
    return ok;
  }

  // Seconds until the oldest check in the window leaves it, so the next one is allowed (for retry-after).
  retryAfter(ip, t) {
    const recent = this.hits.get(ip) || [];
    if (!recent.length) return Math.ceil(this.perIpWindowMs / 1000);
    return Math.max(1, Math.ceil((Math.min(...recent) + this.perIpWindowMs - t) / 1000));
  }

  unhit(ip, t) {
    const recent = this.hits.get(ip) || [];
    const i = recent.lastIndexOf(t);
    if (i >= 0) recent.splice(i, 1);
  }

  prune(now, t) {
    if (this.cache.size > 1000) for (const [k, v] of this.cache) if (now - v.at >= this.cacheMs) this.cache.delete(k);
    if (this.hits.size > 1000) for (const [k, v] of this.hits) if (!v.some((x) => t - x < this.perIpWindowMs)) this.hits.delete(k);
  }

  // The day only moves forward: a check begun before midnight that spends after it counts in the new day.
  spend(now) {
    const day = utcDay(now);
    let u = this.ledger.get();
    if (!u.day || day > u.day) u = { day, credits: 0 };
    if (u.credits >= this.creditsPerDay) return false;
    this.ledger.set({ day: u.day, credits: u.credits + 1 });
    return true;
  }

  refund() {
    const u = this.ledger.get();
    if (u.credits > 0) this.ledger.set({ day: u.day, credits: u.credits - 1 });
  }

  creditsToday() {
    const day = utcDay(this.now());
    const u = this.ledger.get();
    return { day, credits: u.day === day ? u.credits : 0, cap: this.creditsPerDay };
  }

  async attempt(fn) {
    try {
      return { ok: true, value: await fn(), at: this.now() };
    } catch (error) {
      return { ok: false, error, at: this.now() };
    }
  }

  // One Coingecko call inside the daily check budget. It is never retried: each attempt is a credit.
  async api(out, fn) {
    if (!this.spend(out.checkedAt)) {
      out.notes.push(LINES.budget);
      return { skipped: true };
    }
    out.credits += 1;
    const r = await this.attempt(fn);
    if (!r.ok && r.error?.name === 'BudgetError') {
      // The server's own daily cap stopped it before the request: no credit was used.
      this.refund();
      out.credits -= 1;
      out.notes.push(LINES.budget);
      return { skipped: true };
    }
    return r.ok ? { res: r.value, at: r.at } : { error: r.error };
  }

  // The creator's pools on the check lane, without retries and for at most historyMs. A late read is
  // left to the background queue, and the answer says not available.
  async history(wallet) {
    if (!this.creatorHistory) return null;
    if (this.mode === 'replay') return this.attempt(() => this.creatorHistory(wallet)).then((r) => (r.ok ? r.value ?? null : null));
    let timer;
    const late = new Promise((r) => { timer = setTimeout(r, this.historyMs, LATE); });
    try {
      const h = await Promise.race([Promise.resolve().then(() => this.creatorHistory(wallet, { lane: 'check', retries: 0 })), late]);
      // Pools left unclear on the check lane get their LP history read in the background.
      if (h !== LATE && h?.unclear > 0) this.queueCreator(wallet);
      if (h !== LATE) return h ?? null;
      this.queueCreator(wallet);
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  queueCreator(wallet) {
    try {
      this.enqueueCreator?.(wallet);
    } catch {
      // the background queue is a nicety
    }
  }

  stats() {
    try {
      return this.recordStats?.() ?? null;
    } catch {
      return null;
    }
  }

  // How many pools the board has (the record's counted pools), or null when the record's figures are not read.
  boardPools() {
    const n = this.stats()?.counted?.n;
    return Number.isFinite(n) ? n : null;
  }

  // Kaplan-Meier over the store's counted pools, built at most once a minute.
  km(now) {
    try {
      if (this.recordKm) return this.recordKm();
      if (!this.kmCache || now - this.kmCache.at >= KM_MS || now < this.kmCache.at) this.kmCache = { at: now, km: kaplanMeier(rowsFor(this.store.all(), now)) };
      return this.kmCache.km;
    } catch {
      return null;
    }
  }

  // Addresses the record already knows need no chain call to be told apart.
  known(address) {
    const p = this.store.get(address);
    if (p) return { kind: 'pool', record: p };
    const all = this.store.all();
    const byMint = all.filter((x) => x.baseMint === address).sort((a, b) => b.flaggedAt - a.flaggedAt)[0];
    if (byMint) return { kind: 'mint', record: byMint };
    if (all.some((x) => x.chain?.creator === address && x.walletMade !== false) && isOnCurve(b58decode(address))) return { kind: 'wallet' };
    return null;
  }

  async run(address, now) {
    const out = base(address, now, this.mode);
    const known = this.known(address);
    if (known?.kind === 'wallet') return this.wallet(out, address);
    if (known) return this.pool(out, { kind: known.kind, record: known.record });
    if (this.mode === 'replay') return this.notRecorded(out);
    const acc = await this.attempt(() => this.rpc('getAccountInfo', [address, PARSED], LANE));
    if (!acc.ok) return unavailable(out, LINES.solanaDown);
    const v = acc.value?.value ?? null;
    // No account: nothing was ever kept at this address, so there is no history worth a getProgramAccounts.
    if (v === null) return this.noAccount(out, address, acc.at);
    const kind = kindOf(v);
    if (kind === 'wallet') return this.wallet(out, address);
    if (kind === 'mint') return this.mint(out, address, v);
    const decoded = kind === 'pool' ? decodeAccount(v) : null;
    if (decoded) return this.pool(out, { kind: 'pool', info: identity(address, decoded, acc.at) });
    return this.other(out, v, acc.at);
  }

  // Replay, an address the recording does not have. example: the pulled pool the line offers, for the page's link.
  notRecorded(out) {
    const p = this.store.get(REPLAY_EXAMPLE);
    const example = p ? { address: p.pool, symbol: p.symbol ?? null } : null;
    const line = replayLine(this.store.all().length, example);
    return { ...withStatus(out, 'not_supported', line), notes: [line], example };
  }

  noAccount(out, address, at) {
    return {
      ...withStatus(out, 'wallet', LINES.noAccount), kind: 'wallet', facts: [{ text: LINES.noAccount, source: 'Solana', at }],
      wallet: { address, made: null, withdrawn: null, open: null, burned: null, unclear: null, readAt: null, pools: [] },
    };
  }

  // A wallet: its pools on the board first (the number a reader followed here), then all its PumpSwap pools.
  async wallet(out, address) {
    const h = await this.history(address);
    const at = out.checkedAt;
    const mine = this.store.all().filter((p) => p.chain?.creator === address).sort((a, b) => b.flaggedAt - a.flaggedAt);
    const made = h || this.mode !== 'replay' ? { source: 'Solana', at: h?.readAt ?? at } : { source: NOT_READ, at: null };
    const lead = inRecordText(mine, true, null, this.boardPools());
    const facts = [{ text: lead, source: 'Record', at }, { text: historyText(h, true), ...made }];
    const listed = botListText(mine, this.mode === 'replay');
    if (listed) facts.push({ text: listed, source: 'Record', at });
    const pools = mine.map((p) => ({
      pool: p.pool, symbol: p.symbol, createdAt: p.createdAt ?? null, flaggedAt: p.flaggedAt, status: p.status,
      pulledAt: p.status === 'pulled' ? p.pull?.at ?? null : null, solOut: p.status === 'pulled' ? p.pull?.solOut ?? null : null,
    }));
    return {
      ...withStatus(out, 'wallet', lead), kind: 'wallet', facts,
      wallet: {
        address, made: h?.made ?? null, withdrawn: h?.withdrawn ?? null, open: h?.open ?? null, burned: h?.burned ?? null, unclear: h?.unclear ?? null,
        readAt: h?.readAt ?? null, pools,
      },
    };
  }

  async mint(out, mint, acc) {
    const ext = (acc?.data?.parsed?.info?.extensions || []).find((e) => e?.extension === 'tokenMetadata')?.state;
    const token = { mint, symbol: clean(ext?.symbol, 24), name: clean(ext?.name, 80) };
    const api = await this.api(out, () => this.cg.tokenPools(mint, { retries: 0 }));
    if (api.skipped) return { ...unavailable(out, LINES.budget), kind: 'mint', token };
    if (api.error && api.error.status !== 404) return { ...unavailable(out, LINES.apiDown), kind: 'mint', token };
    // The reply names the token even when it has no PumpSwap pool.
    const named = included(api.res).get(`solana_${mint}`);
    token.symbol ??= clean(named?.symbol, 24);
    token.name ??= clean(named?.name, 80);
    const row = api.error ? null : pickPool(api.res, mint);
    if (!row) return { ...withStatus(out, 'no_pool', LINES.noPool), kind: 'mint', token };
    const tok = { mint, symbol: token.symbol ?? row.symbol ?? null, name: token.name ?? row.tokenName ?? null };
    const pa = await this.attempt(() => this.rpc('getAccountInfo', [row.pool, RAW], LANE));
    const decoded = pa.ok ? decodeAccount(pa.value?.value) : null;
    return this.pool(out, { kind: 'mint', address: row.pool, info: decoded && identity(row.pool, decoded, pa.at), row, rowAt: api.at, token: tok });
  }

  other(out, acc, at) {
    const type = acc?.data?.parsed?.type;
    const text = acc?.executable ? 'A program.'
      : type === 'account' ? 'A token account, not a token mint.'
        : acc?.owner === PUMP_AMM ? 'A PumpSwap account that is not a pool.'
          : `An account owned by the program ${short(acc?.owner ?? SYSTEM)}.`;
    return { ...withStatus(out, 'not_supported', LINES.notSupported), kind: 'not_supported', facts: [{ text, source: 'Solana', at }] };
  }

  // Solana reads on the check lane: [LP mint, SOL vault], the creator's LP accounts and the creator's pools.
  async reads(info, record) {
    if (!info || this.mode === 'replay') return { lp: null, creatorLp: undefined };
    const walletMade = !info.canonical;
    const knownPulled = record?.status === 'pulled' || lpState({ lpSupply: info.poolLp }).state === 'withdrawn';
    const holders = () => this.attempt(() => this.rpc('getTokenAccountsByOwner', [info.creator, { mint: info.lpMint }, PARSED], LANE));
    const keys = [info.lpMint, info.solVault].filter(Boolean);
    const [lpRead, first] = await Promise.all([
      this.attempt(() => this.rpc('getMultipleAccounts', [keys, PARSED], LANE)),
      walletMade && !knownPulled ? holders() : null,
    ]);
    const lp = lpRead.ok ? { ...readLp(lpRead.value, info), at: lpRead.at, source: 'Solana' } : null;
    const held = first ?? (walletMade && lp?.supply > 0 ? await holders() : null);
    return { lp, creatorLp: held ? (held.ok ? { amount: lpHeld(held.value), at: held.at } : null) : undefined };
  }

  // The LP mint's newest signatures and up to PULL_TXS of their transactions, newest first. complete: they
  // are every transaction of the LP mint. Null when the signatures could not be read.
  async lpTxs(info) {
    const sigs = await this.attempt(() => this.rpc('getSignaturesForAddress', [info.lpMint, { limit: PULL_SIGS, commitment: 'confirmed' }], LANE));
    if (!sigs.ok || !Array.isArray(sigs.value)) return null;
    const ok = sigs.value.filter((x) => x && !x.err);
    const txs = [];
    let [readAt, failed] = [null, false];
    for (const s of ok.slice(0, PULL_TXS)) {
      const tx = await this.attempt(() => this.rpc('getTransaction', [s.signature, TX], LANE));
      if (!tx.ok || !tx.value) {
        failed = true;
        break;
      }
      txs.push(tx.value);
      readAt = tx.at;
    }
    return { txs, readAt, failed, complete: !failed && sigs.value.length < PULL_SIGS && txs.length === ok.length };
  }

  // A pull the record does not have with its transaction, from an lpTxs read (read now when not given):
  // all of those transactions under the record's rule, so a follow-up is not taken for the pull. Returns
  // the pull, false when those transactions hold none, or null when a read failed before one was found.
  async pullRead(info, supplyNow, anchor = {}, read = undefined) {
    const r = read === undefined ? await this.lpTxs(info) : read;
    if (!r) return null;
    const found = r.txs.length ? pullFrom(r.txs, info, supplyNow, anchor) : null;
    if (found) return { ...found, source: 'Solana', readAt: r.readAt };
    return r.failed ? null : false;
  }

  // What the LP of a wallet pool with no LP tokens in supply did (lpstate.js): the record's pull, or its burn
  // once the tracker read the LP history from creation, else the pool's lp_supply (read when the record gave
  // none), and when that shows a burn, the LP mint's newest transactions. Returns {lp, read, heldSol, lpTx}:
  // the lpState result, the transactions read, the most SOL they show in the vault (null when none read),
  // and what they show (sentence 'no_lp'), null when none were asked for.
  async lpOf(info, record, address) {
    const fromRecord = (state) => ({ lp: { state, burnt: null, withdrawnShare: null, from: 'record', whole: false }, read: null, heldSol: null, lpTx: null });
    if (record?.status === 'pulled') return fromRecord('withdrawn');
    if (record?.lpBurned && record.walletMade !== false && !record.chain?.lpUnsettled && historyFromCreation(record)) return fromRecord('burned');
    if (!info || this.mode === 'replay') return { lp: null, read: null, heldSol: null, lpTx: null };
    let L = info.poolLp;
    if (!Number.isFinite(L)) {
      const pa = await this.attempt(() => this.rpc('getAccountInfo', [address, RAW], LANE));
      L = pa.ok ? decodeAccount(pa.value?.value)?.lpSupply ?? null : null;
    }
    const lp = lpState({ lpSupply: L, mintSupply: 0 });
    if (lp.state !== 'unclear' || !info.lpMint) return { lp, read: null, heldSol: null, lpTx: lp.state === 'unclear' ? 'failed' : null };
    const read = await this.lpTxs(info);
    if (!read || !read.txs.length) return { lp, read, heldSol: null, lpTx: !read || read.failed ? 'failed' : 'none' };
    const { entries, start } = classifyNewest(read.txs, info, 0);
    const history = lpHistory(entries, { complete: read.complete, start });
    const vault = entries.flatMap((e) => [e.solBefore, e.solAfter]).filter(Number.isFinite);
    return { lp: lpState({ lpSupply: L, mintSupply: 0, history }), read, heldSol: vault.length ? Math.max(...vault) : null, lpTx: history.burnt > 0 ? 'burn' : 'read' };
  }

  async pool(out, x) {
    const { kind, record = null } = x;
    let { info = null, row = null, rowAt = null, token = null } = x;
    const address = record?.pool ?? x.address ?? info?.address;
    info ??= record ? recordIdentity(record) : null;
    if (!info && record && this.mode !== 'replay') {
      const pa = await this.attempt(() => this.rpc('getAccountInfo', [address, RAW], LANE));
      const decoded = pa.ok ? decodeAccount(pa.value?.value) : null;
      if (decoded) info = identity(address, decoded, pa.at);
    }
    let apiDown = false;
    const apiPart = async () => {
      if (record || row) return;
      const api = await this.api(out, () => this.cg.pools([address], { retries: 0 }));
      const inc = included(api.res);
      const p = (api.res?.data || []).find((d) => d?.attributes?.address === address);
      if (p) [row, rowAt] = [apiRow(p, inc), api.at];
      else apiDown = !api.skipped;
    };
    const walletMade = info ? !info.canonical : record?.walletMade ?? null;
    const [, chain, read] = await Promise.all([apiPart(), this.reads(info, record), walletMade && info ? this.history(info.creator) : null]);
    if (record) [row, rowAt] = [recordRow(record), record.last?.at ?? record.flaggedAt];
    const tokenMint = row ? (row.baseMint === WSOL ? row.quoteMint : row.baseMint) : record?.baseMint ?? null;
    token ??= record ? { mint: record.baseMint, symbol: record.symbol ?? null, name: null } : row ? { mint: tokenMint, symbol: row.symbol || null, name: row.tokenName ?? null } : null;

    const now = out.checkedAt;
    const lp = chain.lp ?? recordLp(record);
    const supply = lp?.supply ?? null;
    const solNow = lp?.sol ?? null;
    const share = supply > 0 && Number.isFinite(chain.creatorLp?.amount) ? Math.min(1, chain.creatorLp.amount / supply) : null;
    const canonical = info ? info.canonical : !!record?.lpBurned;
    // No LP tokens in supply: withdrawn, burnt, or not known (lpstate.js).
    const { lp: lpNow, read: lpRead, heldSol, lpTx } = walletMade && supply === 0 ? await this.lpOf(info, record, address) : { lp: null, read: null, heldSol: null, lpTx: null };
    const withdrawn = lpNow?.state === 'withdrawn' ? true : lpNow?.state === 'burned' ? false : null;
    const history = withOwn(read, address, lpNow);
    const peakSol = Number.isFinite(record?.chain?.peakSol) ? record.chain.peakSol : null;
    const status = (info || lp
      ? statusOf({ walletMade, canonical, lpSupply: supply, sol: solNow, creatorShare: share, withdrawn, peakSol, heldSol, recorded: record?.status ?? null })
      : null) ?? recordStatus(record);
    // A v1 pull with no signer read came from the API's liquidity events: its source says so.
    const v1Event = record?.pull?.source === 'v1' && typeof record.pull.byCreator !== 'boolean';
    const recordPull = record?.status === 'pulled' && Number.isFinite(record.pull?.at) ? { ...record.pull, source: v1Event ? API_PULL : 'Record' } : null;
    // Outside the record, pulled before the record saw it, or a record pull whose signer was never read
    // (a v1 pull, or a pool already withdrawn when flagged): read the pull on Solana, the record's pull
    // being the fallback. A record pool's removes before its flag do not count, unless it was seen empty.
    const unread = !!recordPull && typeof recordPull.byCreator !== 'boolean';
    const pullTried = status === 'pulled' && (!recordPull || unread) && !!chain.lp && !!info?.lpMint;
    const anchor = record && !record.seenEmpty ? { flaggedAt: record.flaggedAt, peakSol: record.chain?.peakSol ?? null } : {};
    const readPull = pullTried ? await this.pullRead(info, supply, anchor, lpRead ?? undefined) : null;
    const pull = readPull || recordPull;
    const rule = flagRule(row, rowAt ?? now, now, !!record, this.mode === 'replay');
    const mine = info && walletMade ? this.store.all().filter((p) => p.chain?.creator === info.creator) : [];
    // Replay, a pool the record still followed at the end (now): no status, but not 'Not available' either.
    const open = this.mode === 'replay' && status === null ? replayOpen(record?.status, now) : null;
    const s = {
      status, record, now, sol: solNow, supply, share, canonical, walletMade, rule, history, pull, lp: lpNow, lpTx, replay: this.mode === 'replay',
      why: open?.sentence ?? (this.mode === 'replay' ? LINES.replayChain : LINES.solanaDown),
    };

    const facts = [];
    const add = (text, source, at) => facts.push({ text, source, at });
    // A Solana fact that was not read. Live: the read failed at `at`. Replay: nothing is read, so no time.
    const notRead = (text, at) => (this.mode === 'replay' ? add(text, NOT_READ, null) : add(text, 'Solana', at));
    // A pool pump.fun made when the token left its pump.fun launch page (src/solana.js canonical), or a wallet's.
    if (info) add(walletMade ? `Made by the wallet ${short(info.creator)}.` : 'Made by pump.fun when the token left its launch page, not by a wallet.', 'Solana', info.at);
    else notRead('Who made the pool: not available.', now);
    if (Number.isFinite(supply)) {
      if (supply === 0) add('Pool shares left: none.', lp.source, lp.at);
      else if (share !== null) add(`The wallet that made the pool holds ${percent(share)} of the pool shares.`, 'Solana', chain.creatorLp.at);
      else if (walletMade) notRead('Who holds the pool shares: not available.', lp.at ?? now);
      else add('Pool shares left: some. Who holds them was not read.', lp.source, lp.at);
    } else notRead('Pool shares left: not available.', now);
    if (Number.isFinite(solNow)) add(`SOL in the pool: ${sol(solNow)}.`, lp.source, lp.at);
    else if (info && !info.solVault) add('This pool has no SOL side.', 'Solana', info.at);
    else notRead('SOL in the pool: not available.', now);
    if (lpTx === 'failed') add('Pool share transactions: not available.', 'Solana', now);
    else if (lpTx === 'none') add('Pool share transactions: Solana returned none.', 'Solana', now);
    if (readPull) add(`Pull transaction ${short(readPull.sig)}, signed by ${readPull.signers.map(short).join(', ')}.`, 'Solana', readPull.readAt);
    else if (pullTried) add(readPull === false ? `No money taken out in the ${PULL_TXS} latest pool share transactions.` : 'Pull transaction: not available.', 'Solana', now);
    if (row) {
      if (row.createdAt) add(`Made ${whenAgo(row.createdAt, now, s.replay)}.`, 'Coingecko API', rowAt);
      add(volumeText(row, rowAt), 'Coingecko API', rowAt);
      // A pool under a day old at the read: its 24 h counts are all its trades so far, as volumeText says.
      add(`${int(row.tx.h24.buyers)} wallets bought and ${int(row.tx.h24.sellers)} sold ${young(row, rowAt) ? 'so far' : 'in 24 hours'}.`, 'Coingecko API', rowAt);
    } else if (apiDown) add('Coingecko API figures: not available.', 'Coingecko API', now);
    if (walletMade && info) {
      if (history) add(historyText(history, false), 'Solana', history.readAt ?? now);
      else notRead(historyText(null, false), now);
      add(inRecordText(mine, false, address, this.boardPools()), 'Record', now);
    }
    if (record) {
      add(`Spotted ${whenAgo(record.flaggedAt, now, s.replay)}: ${(record.reasons || []).map(plainReason).join('; ')}.`, 'Record', record.flaggedAt);
      if (!counted(record)) add(`The board leaves this pool out: ${notCountedText(record)}.`, 'Record', record.flaggedAt);
    }

    return {
      ...out,
      kind,
      status,
      statusText: status === 'creator_part' && share === 0 ? OTHER_HOLDERS : status ? STATUS_TEXT[status] : open?.statusText ?? NOT_AVAILABLE,
      sentence: sentence(status, s),
      flagRule: rule,
      facts,
      token,
      pool: {
        address, creator: info?.creator ?? null, walletMade, lpMint: info?.lpMint ?? null, solVault: info?.solVault ?? null,
        sol: solNow, lpSupply: supply, creatorLpShare: share, createdAt: row?.createdAt ?? record?.createdAt ?? null,
      },
      creator: walletMade && info ? { wallet: info.creator, made: history?.made ?? null, withdrawn: history?.withdrawn ?? null, readAt: history?.readAt ?? null } : null,
      inRecord: record ? { flaggedAt: record.flaggedAt, status: record.status, pull: record.pull ?? null, counted: counted(record) } : null,
      pull: pull && { at: pull.at, sig: pull.sig ?? null, signers: pull.signers ?? null, byCreator: pull.byCreator ?? null, solOut: pull.solOut ?? null, shape: pull.shape ?? null, source: pull.source },
      box: boxFor(s, this.stats(), this.km(now)),
    };
  }
}

function identity(address, d, at) {
  return { address, creator: d.creator, canonical: d.canonical, lpMint: d.lpMint, solVault: solVault(d), poolLp: d.lpSupply, at };
}

function recordIdentity(p) {
  const c = p.chain;
  if (!c?.creator || !c.lpMint) return null;
  return { address: p.pool, creator: c.creator, canonical: c.canonical ?? p.walletMade === false, lpMint: c.lpMint, solVault: c.solVault ?? null, poolLp: null, at: p.flaggedAt };
}
