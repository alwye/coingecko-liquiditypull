// Pure functions: read pool rows from the Coingecko on-chain API and score the wash pattern.
import { config } from './config.js';
import { toNum } from './util.js';

const HOUR = 3_600_000;
const SOL = 'So11111111111111111111111111111111111111112';
const YOUNG_HOURS = 2; // the scan's second query: pools under 2 h old with at least $30k volume
const YOUNG_MIN_VOLUME = 30_000;

// Names are chosen by anyone: drop control, invisible and direction characters, and cap the length.
const clean = (s, max) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim().slice(0, max);

const idToAddress = (id) => (typeof id === 'string' && id.startsWith('solana_') ? id.slice(7) : null);

function txWindow(t) {
  return {
    buys: toNum(t?.buys) ?? 0,
    sells: toNum(t?.sells) ?? 0,
    buyers: toNum(t?.buyers) ?? 0,
    sellers: toNum(t?.sellers) ?? 0,
    traders: toNum(t?.unique_traders),
  };
}

const VOL_WINDOWS = ['m5', 'm15', 'm30', 'h1', 'h6', 'h24'];

// One pool from megafilter or pools/multi, flattened.
export function poolRow(p, included = new Map()) {
  const a = p?.attributes || {};
  const baseMint = idToAddress(p?.relationships?.base_token?.data?.id);
  const quoteMint = idToAddress(p?.relationships?.quote_token?.data?.id);
  const base = included.get(p?.relationships?.base_token?.data?.id) || {};
  const quote = included.get(p?.relationships?.quote_token?.data?.id) || {};
  const vol = {};
  for (const w of VOL_WINDOWS) vol[w] = toNum(a.volume_usd?.[w]);
  const hasComposition = a.quote_token_liquidity_usd !== undefined;
  return {
    pool: a.address,
    name: clean(a.name, 80),
    dex: idToAddress(p?.relationships?.dex?.data?.id) ?? p?.relationships?.dex?.data?.id ?? null,
    baseMint,
    quoteMint,
    symbol: clean(base.symbol || (a.name || '').split(' / ')[0], 24),
    quoteSymbol: clean(quote.symbol || (a.name || '').split(' / ')[1], 16),
    image: typeof base.image_url === 'string' ? base.image_url : null,
    createdAt: Date.parse(a.pool_created_at) || null,
    reserveUsd: toNum(a.reserve_in_usd),
    fdvUsd: toNum(a.fdv_usd),
    priceUsd: toNum(a.base_token_price_usd),
    priceQuote: toNum(a.base_token_price_quote_token),
    quotePriceUsd: toNum(a.quote_token_price_usd),
    vol,
    tx: { h1: txWindow(a.transactions?.h1), h24: txWindow(a.transactions?.h24) },
    composition: hasComposition
      ? {
          baseLiqUsd: toNum(a.base_token_liquidity_usd),
          quoteLiqUsd: toNum(a.quote_token_liquidity_usd),
          baseBalance: toNum(a.base_token_balance),
          quoteBalance: toNum(a.quote_token_balance),
        }
      : null,
  };
}

export const isSolPair = (r) => r.quoteMint === SOL;

// How many times a day the pool's volume turns over its liquidity.
// For pools younger than a day, the 24h volume covers their whole life, so scale by age.
export function turnover(r, now) {
  if (!(r.reserveUsd > 0)) return { day: null, lastHour: null };
  const ageH = r.createdAt ? (now - r.createdAt) / HOUR : 24;
  const v24 = r.vol.h24 ?? 0;
  const day = (v24 / r.reserveUsd) * (ageH < 24 ? 24 / Math.max(ageH, 1) : 1);
  const lastHour = ((r.vol.h1 ?? 0) / r.reserveUsd) * 24;
  return { day, lastHour };
}

export function walletPattern(r) {
  const t = r.tx.h24;
  const trades = t.buys + t.sells;
  const wallets = t.traders ?? t.buyers + t.sellers;
  return {
    buyers: t.buyers,
    sellers: t.sellers,
    buyerSellerRatio: t.buyers / Math.max(t.sellers, 1),
    tradesPerWallet: wallets > 0 ? trades / wallets : 0,
    trades,
  };
}

// Is this the wash pattern? Returns the reasons in plain words, or null.
export function washReasons(r, now) {
  const turn = turnover(r, now);
  if (turn.day === null || turn.day < config.minTurnoverPerDay) return null;
  const w = walletPattern(r);
  const ageH = r.createdAt ? (now - r.createdAt) / HOUR : 24;
  const ratio = (r.vol.h24 ?? 0) / r.reserveUsd;
  const times = ratio < 9.95 ? ratio.toFixed(1) : String(Math.round(ratio));
  const reasons = [ageH < 24 ? `traded ${times} times its liquidity in ${ageH < 1.5 ? `${Math.round(ageH * 60)} minutes` : `${ageH.toFixed(1)} hours`}` : `traded ${times} times its liquidity in the last day`];
  let fingerprint = false;
  if (w.buyers >= 200 && w.buyerSellerRatio >= config.minBuyerSellerRatio) {
    reasons.push(`${w.buyers.toLocaleString('en')} wallets bought, ${w.sellers.toLocaleString('en')} sold`);
    fingerprint = true;
  }
  if (w.trades >= 1000 && w.tradesPerWallet >= config.minTradesPerWallet) {
    reasons.push(`${Math.round(w.tradesPerWallet).toLocaleString('en')} trades per wallet`);
    fingerprint = true;
  }
  return fingerprint ? reasons : null;
}

// The 24 h volume the flag rule asks of a pool at its age.
export function volumeFloor(r, at) {
  const ageH = r.createdAt ? (at - r.createdAt) / HOUR : null;
  return ageH !== null && ageH < YOUNG_HOURS ? YOUNG_MIN_VOLUME : config.minVolume24hUsd;
}

// The rule's reserve and volume minimums, on one row read at `at`.
export const meetsFloors = (r, at) => r.reserveUsd >= config.minReserveUsd && (r.vol.h24 ?? 0) >= volumeFloor(r, at);

// Liquidity on the SOL side of the pool, in USD. Composition is fresh; reserve_in_usd can stay stale after a drain.
export function solSideUsd(r) {
  if (!r.composition) return null;
  return r.composition.quoteLiqUsd;
}

// Drained: the SOL side is nearly gone compared with the most we have seen.
export function looksDrained(r, peakSolSideUsd) {
  const now = solSideUsd(r);
  if (now === null) return false;
  if (now < 100) return true;
  return peakSolSideUsd > 0 && now < peakSolSideUsd * 0.05;
}
