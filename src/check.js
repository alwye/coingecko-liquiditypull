// The check: what a pasted address is, read now on Solana and the Coingecko API.
// Every fact names its source (Solana, Coingecko API or Record) and its read time.
import { config } from './config.js';
import { counted } from './record.js';
import { poolRow, isSolPair, washReasons, turnover, walletPattern } from './signals.js';
import { b58decode, decodePool, isAddress, isOnCurve, solVault, PUMP_AMM, WSOL } from './solana.js';
import { toNum, utcDay } from './util.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const ATTRIBUTION = { text: 'Data by Coingecko API', url: 'https://www.coingecko.com/en/api' };
const SYSTEM = '11111111111111111111111111111111';
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
const PARSED = { encoding: 'jsonParsed', commitment: 'confirmed' };
const RAW = { encoding: 'base64', commitment: 'confirmed' };
const LANE = { lane: 'check' };
const LOCKED_LP = 100; // a withdrawn pool keeps 100 LP units that were never minted
const EMPTY_SOL = 0.5;
const ONE_WALLET = 0.9;
const YOUNG_HOURS = 2; // the scan's second query: pools under 2 h old with at least $30k volume
const YOUNG_MIN_VOLUME = 30_000;

export const STATUS_TEXT = {
  pulled: 'Pulled',
  emptied: 'Emptied',
  lp_burned: 'LP burned',
  one_wallet: 'One wallet holds the liquidity',
  creator_part: 'Creator holds part',
  no_pool: 'No PumpSwap pool',
  wallet: 'Wallet',
  not_supported: 'Not supported',
};
const NOT_AVAILABLE = 'Not available';

export const LINES = {
  badAddress: 'Not a Solana address.',
  tooMany: 'Too many checks from this address. Try again in a few minutes.',
  notSupported: 'Not a token, PumpSwap pool or wallet.',
  noPool: 'No PumpSwap pool found for this token on Coingecko.',
  budget: 'Coingecko part skipped: daily check budget used.',
  replay: 'Replay: only addresses in the recording can be checked.',
  solanaDown: 'Not available: Solana could not be read just now.',
  replayChain: 'Not available: a replay reads nothing on Solana.',
  apiDown: 'Not available: the Coingecko API could not be read just now.',
  failed: 'Not available: the check could not finish just now.',
  skipList: 'Its flagged pools are on the skip list: /api/flags.',
  ifYouHold: "If you hold it: a pull takes the pool's SOL in one transaction. On 6 Dec, bots traded until a median 1.5 s before each pull, and the price in SOL was still rising (recorded study, 48 pulls).",
  repeatCreators: '615 of 623 recent pools of repeat creators were pulled, all by their creator, a median 10 min after creation. Most were small (recorded study, 3 to 6 Dec).',
  noBaseRate: 'No base rate yet for pools like this.',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const clean = (s, max) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim().slice(0, max) || null;
const int = (n) => Math.round(n).toLocaleString('en');
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const plural = (n, one, many) => (n === 1 ? one : many);
const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const times = (x) => (x < 9.95 ? x.toFixed(1) : int(x));
const date = (ms) => `${new Date(ms).getUTCDate()} ${MONTHS[new Date(ms).getUTCMonth()]}`;

function clock(ms, now, secs = false) {
  const t = new Date(ms).toISOString().slice(11, secs ? 19 : 16);
  return utcDay(ms) === utcDay(now) ? `${t} UTC` : `${date(ms)} ${t} UTC`;
}

function ago(ms, now) {
  const m = Math.max(0, Math.round((now - ms) / MIN));
  if (m < 90) return `${m} ${plural(m, 'minute', 'minutes')} ago`;
  if (m < 48 * 60) return `${(m / 60).toFixed(1)} hours ago`;
  return `${Math.round(m / 1440)} days ago`;
}

function usd(x) {
  if (!Number.isFinite(x)) return 'not available';
  if (x >= 1e6) return `$${(x / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(x < 1e5 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `$${Math.round(x)}`;
}

function sol(x) {
  if (x === 0) return '0 SOL';
  if (x < 0.01) return 'less than 0.01 SOL';
  if (x < 10) return `${x.toFixed(2)} SOL`;
  if (x < 1000) return `${x.toFixed(1).replace(/\.0$/, '')} SOL`;
  return `${int(x)} SOL`;
}

function percent(x) {
  if (x >= 1) return '100%';
  if (x >= 0.99) return `${(Math.floor(x * 1000) / 10).toFixed(1)}%`;
  if (x >= 0.01) return `${Math.floor(x * 100)}%`;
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

// Liquidity status from the chain. Null when the reads needed for it are missing. withdrawn: the pool's
// lp_supply is back to the locked 100 units (or the record has the pull), so SOL sent in since does not matter.
export function statusOf({ walletMade, canonical, lpSupply, sol: s, creatorShare, withdrawn = null }) {
  const known = Number.isFinite(s);
  if (walletMade && lpSupply === 0 && (withdrawn === true || !(known && s >= EMPTY_SOL))) return 'pulled';
  if (known && s < EMPTY_SOL && (canonical || lpSupply > 0)) return 'emptied';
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

function floorMisses(r, at) {
  const out = [];
  if (r.dex !== 'pumpswap') out.push('not a PumpSwap pool');
  if (!isSolPair(r)) out.push('not quoted in SOL');
  if (!(r.reserveUsd >= config.minReserveUsd)) out.push(`liquidity ${usd(r.reserveUsd ?? 0)} is under ${usd(config.minReserveUsd)}`);
  const ageH = r.createdAt ? (at - r.createdAt) / HOUR : null;
  if (ageH !== null && ageH > config.maxAgeHours) out.push(`made ${int(ageH)} hours ago, over ${config.maxAgeHours}`);
  const floor = ageH !== null && ageH < YOUNG_HOURS ? YOUNG_MIN_VOLUME : config.minVolume24hUsd;
  if (!((r.vol.h24 ?? 0) >= floor)) out.push(`24 h volume ${usd(r.vol.h24 ?? 0)} is under ${usd(floor)}`);
  return out;
}

function noWash(r, at) {
  const day = turnover(r, at).day;
  if (day === null) return 'no liquidity figure to compare the volume with';
  if (day < config.minTurnoverPerDay) return `traded ${times(day)} times its liquidity a day, under ${config.minTurnoverPerDay}`;
  const w = walletPattern(r);
  if (r.noTradeCounts) return `wallet pattern not known: ${int(w.buyers)} wallets bought and ${int(w.sellers)} sold, and the record keeps no trade counts`;
  const perWallet = w.trades > 0 ? `, ${int(w.tradesPerWallet)} trades per wallet` : '';
  return `no bot-fleet wallet pattern: ${int(w.buyers)} wallets bought and ${int(w.sellers)} sold${perWallet}`;
}

// The scan's floors and wash pattern on one API row, read at `at`. Stored record values keep no trade
// counts, so when only the wallet pattern misses, the trades-per-wallet test cannot run: met is null.
export function flagRule(r, at, now, stored = false) {
  if (!r) return { met: null, text: 'Flag rule now: not available.', reasons: [], at: null };
  const why = floorMisses(r, at);
  const wash = washReasons(r, at);
  const unknown = !wash && !why.length && r.noTradeCounts && turnover(r, at).day >= config.minTurnoverPerDay;
  if (!wash) why.push(noWash(r, at));
  const met = unknown ? null : why.length === 0;
  const reasons = met ? wash : why;
  const read = stored ? ` (Coingecko API values read ${clock(at, now)})` : '';
  const word = met === null ? 'not known' : met ? 'met' : 'not met';
  return { met, text: `Flag rule now: ${word}${read}. ${upper(reasons.join('; '))}.`, reasons, at };
}

function readLp(res, info) {
  const [mint, vault] = res?.value || [];
  let s = null;
  if (info.solVault && vault === null) s = 0; // closed account: nothing left
  else if (info.solVault && vault?.data?.parsed?.info?.mint === WSOL) s = toNum(vault.data.parsed.info.tokenAmount?.uiAmountString);
  return { supply: toNum(mint?.data?.parsed?.info?.supply), sol: s };
}

const lpHeld = (res) => (res?.value || []).reduce((s, a) => s + (toNum(a?.account?.data?.parsed?.info?.tokenAmount?.amount) ?? 0), 0);

function recordLp(p) {
  const c = p?.chain;
  if (!Number.isFinite(c?.lpSupplyNow) && !Number.isFinite(c?.solNow)) return null;
  return { supply: toNum(c.lpSupplyNow), sol: toNum(c.solNow), at: c.solAt ?? null, source: 'Record' };
}

function pullSentence(pull, flaggedAt, now) {
  const who = pull.byCreator === true ? ' by the wallet that made the pool' : pull.byCreator === false ? ' by a wallet other than the one that made the pool' : '';
  const shape = { withdraw: ' in one transaction', 'withdraw + sell': ' in one transaction that also sold tokens', 'in steps': ' in steps' }[pull.shape] ?? '';
  const tail = [];
  if (Number.isFinite(pull.solOut)) tail.push(`${sol(pull.solOut)} out${shape}`);
  if (Number.isFinite(flaggedAt)) {
    const m = Math.round(Math.abs(pull.at - flaggedAt) / MIN);
    tail.push(`${m} min ${pull.at >= flaggedAt ? 'after' : 'before'} the flag`);
  }
  const s = `Pulled at ${clock(pull.at, now, true)}${who}${tail.length ? `: ${tail.join(', ')}` : ''}.`;
  return pull.byCreator === true || pull.byCreator === false ? s : `${s} Signer not read yet.`;
}

function sentence(status, s) {
  const burned = s.canonical || s.supply === 0;
  if (status === 'pulled') {
    if (s.record?.status === 'pulled' && Number.isFinite(s.record.pull?.at)) return pullSentence(s.record.pull, s.record.flaggedAt, s.now);
    return `The liquidity was withdrawn: no LP tokens are left${Number.isFinite(s.sol) ? ` and the pool holds ${sol(s.sol)}` : ''}.`;
  }
  if (status === 'emptied') {
    if (!Number.isFinite(s.sol)) return `The record shows the pool emptied${s.record?.emptiedAt ? ` at ${clock(s.record.emptiedAt, s.now)}` : ''}.`;
    return burned ? `The LP tokens are burned and only ${sol(s.sol)} is left in the pool: trading took its SOL out.` : `Only ${sol(s.sol)} is left in the pool, and its LP tokens were not all withdrawn.`;
  }
  if (status === 'lp_burned') {
    // Anyone can deposit into a pump.fun pool and get LP tokens that withdraw their share.
    return s.supply > 0
      ? 'pump.fun burned its LP tokens, but some LP tokens are in supply: their holders can withdraw their share. Trading can still empty the pool.'
      : 'The LP tokens are burned, so no one can withdraw the liquidity. Trading can still empty the pool.';
  }
  if (status === 'one_wallet') return `The wallet that made this pool holds ${percent(s.share)} of its LP tokens and can withdraw ${s.share >= 1 ? 'all the liquidity' : 'that share of the liquidity'} at any time.`;
  if (status === 'creator_part') return `The wallet that made this pool holds ${percent(s.share)} of its LP tokens. Other holders not read.`;
  return s.why;
}

function historyText(h, self) {
  if (!h) return `Pools made by ${self ? 'this' : 'the'} wallet: not available.`;
  if (!h.made) return 'This wallet made no PumpSwap pools.';
  return `This wallet made ${int(h.made)} PumpSwap ${plural(h.made, 'pool', 'pools')}. ${int(h.withdrawn)} ${plural(h.withdrawn, 'is', 'are')} withdrawn.`;
}

function inRecordText(mine) {
  if (!mine.length) return 'In this record: no flagged pools from this wallet.';
  const pulled = mine.filter((p) => p.status === 'pulled').length;
  return `In this record: ${mine.length} flagged ${plural(mine.length, 'pool', 'pools')} from this wallet, ${pulled} pulled.`;
}

function notCountedText(p) {
  if (p.seenEmpty) return 'the pool was already empty on Solana when first seen';
  if (p.lpBurned || p.walletMade === false) return 'a pump.fun pool with burned LP tokens';
  if (p.coldStart) return 'flagged in a late scan';
  return 'its maker was not read on Solana';
}

function volumeText(r, at) {
  const v = r.vol.h24;
  if (!Number.isFinite(v)) return 'Volume: not available.';
  const day = turnover(r, at).day;
  // Under $100 of liquidity (a pulled pool) the ratio means nothing.
  const rate = Number.isFinite(day) && r.reserveUsd >= 100 ? `, ${times(day)} times its liquidity a day` : '';
  const young = r.createdAt && at - r.createdAt < 24 * HOUR;
  return `${young ? 'Volume so far' : 'Volume in 24 hours'}: ${usd(v)}${rate}.`;
}

function recordLine(stats) {
  const since = Number.isFinite(stats.from) ? `Record since ${date(stats.from)} ${new Date(stats.from).toISOString().slice(11, 16)} UTC` : 'Record';
  const { n, medianMin } = stats.km;
  return medianMin === null
    ? `${since}: fewer than half of flagged pools were pulled so far (n=${n}).`
    : `${since}: half of flagged pools were pulled within ${Math.round(medianMin)} min of the flag (n=${n}).`;
}

// The record's next-30 row at or before the pool's time since its flag.
function riskLine(stats, minutes) {
  const row = (stats.km.next30 || []).filter((r) => r.t <= minutes).at(-1);
  if (!row) return null;
  if (row.rate === null) return `Fewer than 10 recorded pools were still trading ${row.t} min after the flag, so no rate is shown.`;
  const who = row.t === 0 ? 'Of all flagged pools' : `Of those still trading ${row.t} min after the flag`;
  return `${who}, ${Math.round(row.rate * 100)}% were pulled in the next 30 min (${row.atRisk} at risk). An average, not a forecast.`;
}

function boxFor(s, stats) {
  // Burned LP tokens: no one can pull the pool, so the pull figures do not apply to it.
  if (s.status === 'lp_burned') return { kind: 'none', lines: [LINES.noBaseRate] };
  const ended = s.status === 'pulled' || s.status === 'emptied';
  if (s.walletMade !== false && (s.record || s.rule?.met) && stats?.km) {
    const live = s.record && !ended && (s.record.status === 'trading' || s.record.status === 'quiet');
    const lines = [recordLine(stats), live ? riskLine(stats, (s.now - s.record.flaggedAt) / MIN) : null, ended ? null : LINES.ifYouHold];
    return { kind: 'flagged', lines: lines.filter(Boolean) };
  }
  const own = s.status === 'pulled' ? 1 : 0;
  if (s.walletMade && s.history && s.history.withdrawn - own > 0) return { kind: 'creator_history', lines: [LINES.repeatCreators] };
  return { kind: 'none', lines: [LINES.noBaseRate] };
}

function base(address, now, mode) {
  return {
    attribution: ATTRIBUTION, mode, address, kind: null, status: null, statusText: NOT_AVAILABLE, sentence: null,
    flagRule: null, facts: [], token: null, pool: null, creator: null, inRecord: null,
    box: { kind: 'none', lines: [] }, wallet: null, notes: [], credits: 0, checkedAt: now,
  };
}

// One window per IPv4 address and per IPv6 /64: one client usually holds a whole /64.
function ipKey(ip) {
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

export class Checker {
  constructor({ rpc, cg, store, creatorHistory = null, recordStats = null, now = Date.now, cacheMs = 60_000, perIp = 20, perIpWindowMs = 600_000, creditsPerDay = 500, mode = 'live' } = {}) {
    Object.assign(this, { rpc, cg, store, creatorHistory, recordStats, now, cacheMs, perIp, perIpWindowMs, creditsPerDay, mode });
    this.cache = new Map();
    this.hits = new Map();
    this.usage = { day: null, credits: 0 };
  }

  async check(address, ip) {
    const a = typeof address === 'string' ? address.trim() : '';
    if (!isAddress(a)) return { error: 'bad_address', message: LINES.badAddress };
    const now = this.now();
    if (!this.allow(ipKey(ip), now)) return { error: 'rate_limited', message: LINES.tooMany };
    const hit = this.cache.get(a);
    if (hit && now - hit.at < this.cacheMs) return hit.result;
    const result = this.run(a, now).catch(() => {
      if (this.cache.get(a)?.result === result) this.cache.delete(a);
      return unavailable(base(a, now, this.mode), LINES.failed);
    });
    this.cache.set(a, { at: now, result });
    this.prune(now);
    return result;
  }

  // A sliding window of accepted checks per IP.
  allow(ip, now) {
    const recent = (this.hits.get(ip) || []).filter((t) => now - t < this.perIpWindowMs);
    const ok = recent.length < this.perIp;
    if (ok) recent.push(now);
    this.hits.set(ip, recent);
    return ok;
  }

  prune(now) {
    if (this.cache.size > 1000) for (const [k, v] of this.cache) if (now - v.at >= this.cacheMs) this.cache.delete(k);
    if (this.hits.size > 1000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.perIpWindowMs)) this.hits.delete(k);
  }

  // The day only moves forward: a check begun before midnight that spends after it counts in the new day.
  spend(now) {
    const day = utcDay(now);
    if (this.usage.day === null || day > this.usage.day) this.usage = { day, credits: 0 };
    if (this.usage.credits >= this.creditsPerDay) return false;
    this.usage.credits++;
    return true;
  }

  creditsToday() {
    const day = utcDay(this.now());
    return { day, credits: this.usage.day === day ? this.usage.credits : 0, cap: this.creditsPerDay };
  }

  async attempt(fn) {
    try {
      return { ok: true, value: await fn(), at: this.now() };
    } catch (error) {
      return { ok: false, error, at: this.now() };
    }
  }

  // One Coingecko call inside the daily check budget.
  async api(out, fn) {
    if (!this.spend(out.checkedAt)) {
      out.notes.push(LINES.budget);
      return { skipped: true };
    }
    out.credits += 1;
    const r = await this.attempt(fn);
    return r.ok ? { res: r.value, at: r.at } : { error: r.error };
  }

  async history(wallet) {
    if (!this.creatorHistory) return null;
    try {
      return (await this.creatorHistory(wallet, LANE)) ?? null;
    } catch {
      return null;
    }
  }

  stats() {
    try {
      return this.recordStats?.() ?? null;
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
    if (this.mode === 'replay') return { ...withStatus(out, 'not_supported', LINES.replay), notes: [LINES.replay] };
    const acc = await this.attempt(() => this.rpc('getAccountInfo', [address, PARSED], LANE));
    if (!acc.ok) return unavailable(out, LINES.solanaDown);
    const v = acc.value?.value ?? null;
    const kind = kindOf(v);
    if (kind === 'wallet') return this.wallet(out, address);
    if (kind === 'mint') return this.mint(out, address, v);
    const decoded = kind === 'pool' ? decodeAccount(v) : null;
    if (decoded) return this.pool(out, { kind: 'pool', info: identity(address, decoded, acc.at) });
    return this.other(out, v, acc.at);
  }

  async wallet(out, address) {
    const h = await this.history(address);
    const at = out.checkedAt;
    const mine = this.store.all().filter((p) => p.chain?.creator === address).sort((a, b) => b.flaggedAt - a.flaggedAt);
    const facts = [{ text: historyText(h, true), source: 'Solana', at: h?.readAt ?? at }, { text: inRecordText(mine), source: 'Record', at }];
    if (mine.length) facts.push({ text: LINES.skipList, source: 'Record', at });
    const pools = mine.map((p) => ({
      pool: p.pool, symbol: p.symbol, createdAt: p.createdAt ?? null, flaggedAt: p.flaggedAt, status: p.status,
      pulledAt: p.status === 'pulled' ? p.pull?.at ?? null : null, solOut: p.status === 'pulled' ? p.pull?.solOut ?? null : null,
    }));
    const sentence = h ? historyText(h, true) : 'A wallet. Its PumpSwap pools: not available.';
    return {
      ...withStatus(out, 'wallet', sentence), kind: 'wallet', facts,
      wallet: { address, made: h?.made ?? null, withdrawn: h?.withdrawn ?? null, open: h?.open ?? null, readAt: h?.readAt ?? null, pools },
    };
  }

  async mint(out, mint, acc) {
    const ext = (acc?.data?.parsed?.info?.extensions || []).find((e) => e?.extension === 'tokenMetadata')?.state;
    const token = { mint, symbol: clean(ext?.symbol, 24), name: clean(ext?.name, 80) };
    const api = await this.api(out, () => this.cg.tokenPools(mint));
    if (api.skipped) return { ...unavailable(out, LINES.budget), kind: 'mint', token };
    if (api.error && api.error.status !== 404) return { ...unavailable(out, LINES.apiDown), kind: 'mint', token };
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
    const knownPulled = record?.status === 'pulled' || (Number.isFinite(info.poolLp) && info.poolLp <= LOCKED_LP);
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
      const api = await this.api(out, () => this.cg.pools([address]));
      const inc = included(api.res);
      const p = (api.res?.data || []).find((d) => d?.attributes?.address === address);
      if (p) [row, rowAt] = [apiRow(p, inc), api.at];
      else apiDown = !api.skipped;
    };
    const walletMade = info ? !info.canonical : record?.walletMade ?? null;
    const [, chain, history] = await Promise.all([apiPart(), this.reads(info, record), walletMade && info ? this.history(info.creator) : null]);
    if (record) [row, rowAt] = [recordRow(record), record.last?.at ?? record.flaggedAt];
    const tokenMint = row ? (row.baseMint === WSOL ? row.quoteMint : row.baseMint) : record?.baseMint ?? null;
    token ??= record ? { mint: record.baseMint, symbol: record.symbol ?? null, name: null } : row ? { mint: tokenMint, symbol: row.symbol || null, name: row.tokenName ?? null } : null;

    const now = out.checkedAt;
    const lp = chain.lp ?? recordLp(record);
    const supply = lp?.supply ?? null;
    const solNow = lp?.sol ?? null;
    const share = supply > 0 && Number.isFinite(chain.creatorLp?.amount) ? Math.min(1, chain.creatorLp.amount / supply) : null;
    const canonical = info ? info.canonical : !!record?.lpBurned;
    const withdrawn = Number.isFinite(info?.poolLp) ? info.poolLp <= LOCKED_LP : record?.status === 'pulled' || null;
    const status = (info || lp ? statusOf({ walletMade, canonical, lpSupply: supply, sol: solNow, creatorShare: share, withdrawn }) : null) ?? recordStatus(record);
    const rule = flagRule(row, rowAt ?? now, now, !!record);
    const mine = info && walletMade ? this.store.all().filter((p) => p.chain?.creator === info.creator) : [];
    const s = { status, record, now, sol: solNow, supply, share, canonical, walletMade, rule, history, why: this.mode === 'replay' ? LINES.replayChain : LINES.solanaDown };

    const facts = [];
    const add = (text, source, at) => facts.push({ text, source, at });
    if (info) add(walletMade ? `Made by ${short(info.creator)}, a wallet, not pump.fun.` : 'Made by pump.fun, not by a wallet.', 'Solana', info.at);
    else add('Who made the pool: not available.', 'Solana', now);
    if (Number.isFinite(supply)) {
      if (supply === 0) add('LP tokens in supply: 0.', lp.source, lp.at);
      else if (share !== null) add(`The wallet that made the pool holds ${percent(share)} of the LP tokens.`, 'Solana', chain.creatorLp.at);
      else add(walletMade ? 'Who holds the LP tokens: not available.' : 'Some LP tokens are in supply. Holders not read.', 'Solana', lp.at ?? now);
    } else add('LP tokens: not available.', 'Solana', now);
    if (Number.isFinite(solNow)) add(`SOL in the pool: ${sol(solNow)}.`, lp.source, lp.at);
    else if (info && !info.solVault) add('This pool has no SOL side.', 'Solana', info.at);
    else add('SOL in the pool: not available.', 'Solana', now);
    if (row) {
      if (row.createdAt) add(`Made ${clock(row.createdAt, now)}, ${ago(row.createdAt, now)}.`, 'Coingecko API', rowAt);
      add(volumeText(row, rowAt), 'Coingecko API', rowAt);
      add(`${int(row.tx.h24.buyers)} wallets bought and ${int(row.tx.h24.sellers)} sold in 24 hours.`, 'Coingecko API', rowAt);
    } else if (apiDown) add('Coingecko API figures: not available.', 'Coingecko API', now);
    if (walletMade && info) {
      add(historyText(history, false), 'Solana', history?.readAt ?? now);
      add(inRecordText(mine), 'Record', now);
    }
    if (record) {
      add(`Flagged ${clock(record.flaggedAt, now)}, ${ago(record.flaggedAt, now)}: ${(record.reasons || []).join('; ')}.`, 'Record', record.flaggedAt);
      if (!counted(record)) add(`Listed in the record, not counted: ${notCountedText(record)}.`, 'Record', record.flaggedAt);
    }

    return {
      ...out,
      kind,
      status,
      statusText: status ? STATUS_TEXT[status] : NOT_AVAILABLE,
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
      box: boxFor(s, this.stats()),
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
