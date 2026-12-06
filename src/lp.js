// Pure functions: fee rates, the toll paid by volume and liquidity ownership.

const WINDOW_MIN = { m5: 5, m15: 15, m30: 30, h1: 60, h6: 360, h24: 1440 };

// Fee rates in basis points. Non-pump pools pay the flat fees; pump pools pay by market-cap tier.
export function feeRates(pool, feeConfig, fdvUsd, solUsd) {
  if (!pool || !feeConfig) return null;
  if (!pool.canonical) return { ...feeConfig.flat, tier: 'flat' };
  if (!(fdvUsd > 0) || !(solUsd > 0) || !feeConfig.tiers.length) return null;
  const mcapLamports = (fdvUsd / solUsd) * 1e9;
  const tiers = [...feeConfig.tiers].sort((a, b) => a.marketCapLamports - b.marketCapLamports);
  let pick = tiers[0];
  for (const t of tiers) if (mcapLamports >= t.marketCapLamports) pick = t;
  return { ...pick.fees, tier: 'market cap' };
}

export function toll(volumeUsd, rates) {
  if (!rates || !(volumeUsd >= 0)) return null;
  return {
    lpUsd: (volumeUsd * rates.lpBps) / 1e4,
    protocolUsd: (volumeUsd * rates.protocolBps) / 1e4,
    creatorUsd: (volumeUsd * rates.creatorBps) / 1e4,
  };
}

// Volume traded in the last `elapsedMs`, estimated from the smallest window that covers it.
// Checks run a few seconds over 5 minutes, so a window counts if it covers 90% of the gap.
export function volumeSince(vol, elapsedMs) {
  const mins = Math.max(0, elapsedMs / 60_000);
  for (const w of Object.keys(WINDOW_MIN)) {
    const v = vol?.[w];
    if (WINDOW_MIN[w] >= mins * 0.9 && Number.isFinite(v)) return v * Math.min(1.1, mins / WINDOW_MIN[w]);
  }
  return Number.isFinite(vol?.h24) ? vol.h24 : 0;
}

// Volume since the last check and the pool's lifetime volume. Under a day old, the API's
// 24-hour volume is the whole life of the pool, so its growth is exact. Later, windows estimate it.
export function volumeStep(volume, r, ageMs, now) {
  const young = ageMs !== null && ageMs <= 86_400_000;
  const h24 = r.vol?.h24;
  if (young && Number.isFinite(h24)) {
    const prev = Number.isFinite(volume.h24) ? volume.h24 : h24;
    const step = Math.max(0, h24 - prev);
    return { step, volume: { lifeUsd: Math.max(volume.lifeUsd, h24), exact: volume.exact !== false, h24, at: now } };
  }
  const step = volumeSince(r.vol, now - volume.at);
  return { step, volume: { lifeUsd: volume.lifeUsd + step, exact: false, h24: Number.isFinite(h24) ? h24 : volume.h24, at: now } };
}

// Who supplied the liquidity, from liquidity events plus the pool creator read on chain.
// A pool's first deposit is made when it is created and is not an "add" event, so it belongs to the creator.
export function ownership(events, creator) {
  const adds = events.filter((e) => e.kind === 'add');
  const removes = events.filter((e) => e.kind === 'remove');
  const outside = new Map();
  let creatorAddsUsd = 0;
  for (const e of adds) {
    if (creator && e.wallet === creator) creatorAddsUsd += e.usd;
    else outside.set(e.wallet, (outside.get(e.wallet) || 0) + e.usd);
  }
  const outsideUsd = [...outside.values()].reduce((s, x) => s + x, 0);
  const biggestRemove = removes.reduce((best, e) => (!best || e.usd > best.usd ? e : best), null);
  return {
    creator: creator || null,
    creatorAddsUsd,
    outsideWallets: outside.size,
    outsideUsd,
    removes: removes.length,
    removedUsd: removes.reduce((s, e) => s + e.usd, 0),
    biggestRemove,
  };
}

export function parseEvents(data) {
  return (data || [])
    .map((d) => d?.attributes || {})
    .map((a) => ({
      kind: a.kind,
      at: Date.parse(a.block_timestamp) || null,
      tx: typeof a.tx_hash === 'string' ? a.tx_hash : null,
      wallet: typeof a.tx_from_address === 'string' ? a.tx_from_address : null,
      usd: Number(a.volume_in_usd) || 0,
    }))
    .filter((e) => (e.kind === 'add' || e.kind === 'remove') && e.at && e.tx)
    .sort((a, b) => a.at - b.at);
}

// The drain: one wallet's removes since `sinceMs`, added up, taking at least half the liquidity.
// Pulls often come in two or three transactions. With `sinceMs` null the whole history counts.
// The time is that wallet's last remove; the transaction is its biggest.
export function drainEvent(events, liquidityUsd, sinceMs = null) {
  const byWallet = new Map();
  for (const e of events) {
    if (e.kind !== 'remove' || (sinceMs !== null && e.at < sinceMs)) continue;
    const key = e.wallet || e.tx;
    const w = byWallet.get(key) || { wallet: e.wallet, usd: 0, at: 0, tx: null, biggest: -1, count: 0 };
    w.usd += e.usd;
    w.count++;
    w.at = Math.max(w.at, e.at);
    if (e.usd > w.biggest) { w.biggest = e.usd; w.tx = e.tx; }
    byWallet.set(key, w);
  }
  if (!byWallet.size) return null;
  const top = [...byWallet.values()].reduce((a, b) => (b.usd > a.usd ? b : a));
  const floor = Math.max(1000, (liquidityUsd || 0) * 0.5);
  return top.usd >= floor ? { wallet: top.wallet, usd: top.usd, at: top.at, tx: top.tx, count: top.count } : null;
}
