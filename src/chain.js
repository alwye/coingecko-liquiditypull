// Chain watch, liquidity transactions and pulls, read from Solana. Pure functions, plus thin IO
// helpers that take an injected rpc(method, params, {lane}).

const WSOL = 'So11111111111111111111111111111111111111112';
const EMPTY = 0.05; // a vault under 5% of the reference SOL is empty
const LP_MOVE = 0.01; // an LP supply change of 1% or more calls for a transaction read
const SELL_GAP = 0.01; // SOL share out above the LP share by more than 1 point: a sell in the same transaction
const STEP = 0.05; // an earlier remove of 5% or more of the LP makes a pull 'in steps'
const FOLLOW_MS = 10 * 60_000;
const MAX_PAGES = 20;
const OPEN = new Set(['trading', 'quiet']);

const watched = (p) => !!(p?.chain?.lpMint && p.chain.solVault);
const isRaw = (s) => typeof s === 'string' && /^\d+$/.test(s);
const big = (s) => BigInt(s ?? 0);

// Keys for one getMultipleAccounts call: [LP mint, SOL vault] per pool. Callers chunk by 50 pools.
export const watchKeys = (pools) => pools.filter(watched).flatMap((p) => [p.chain.lpMint, p.chain.solVault]);

function mintSupply(acc) {
  if (acc === null) return 0;
  const parsed = acc?.data?.parsed;
  return parsed?.type === 'mint' && isRaw(parsed.info?.supply) ? Number(parsed.info.supply) : null;
}

function vaultSol(acc) {
  if (acc === null) return 0;
  const parsed = acc?.data?.parsed;
  const t = parsed?.info?.tokenAmount;
  if (parsed?.type !== 'account' || parsed.info?.mint !== WSOL || !isRaw(t?.amount) || !Number.isInteger(t.decimals)) return null;
  return Number(t.amount) / 10 ** t.decimals;
}

// A jsonParsed getMultipleAccounts value in watchKeys order -> Map(pool -> {lpSupply, sol}).
// A closed account reads as 0; a pool with an unreadable entry is left out.
export function decodeWatch(value, pools) {
  const out = new Map();
  pools.filter(watched).forEach((p, i) => {
    const lpSupply = mintSupply(value?.[2 * i]);
    const sol = vaultSol(value?.[2 * i + 1]);
    if (lpSupply !== null && sol !== null) out.set(p.pool, { lpSupply, sol });
  });
  return out;
}

// 'json' encoding: the header marks signers and writable keys; v0 lookup addresses follow the
// static keys, writable first.
function headerKeys(msg, loaded) {
  const { numRequiredSignatures: signed = 1, numReadonlySignedAccounts: roSigned = 0, numReadonlyUnsignedAccounts: roUnsigned = 0 } = msg.header || {};
  const n = msg.accountKeys.length;
  return [
    ...msg.accountKeys.map((pubkey, i) => ({ pubkey, signer: i < signed, writable: i < signed ? i < signed - roSigned : i < n - roUnsigned })),
    ...(loaded?.writable || []).map((pubkey) => ({ pubkey, signer: false, writable: true })),
    ...(loaded?.readonly || []).map((pubkey) => ({ pubkey, signer: false, writable: false })),
  ];
}

// A getTransaction reply in 'json' or 'jsonParsed' encoding -> {sig, at, err, keys, pre, post}.
// Token balances become {key, mint, owner, amount (raw string), decimals}.
export function normalizeTx(tx) {
  if (tx?.keys && tx.pre && tx.post) return tx;
  const msg = tx?.transaction?.message;
  if (!msg?.accountKeys?.length || !tx.meta) return null;
  const keys = typeof msg.accountKeys[0] === 'string'
    ? headerKeys(msg, tx.meta.loadedAddresses)
    : msg.accountKeys.map((k) => ({ pubkey: k.pubkey, signer: !!k.signer, writable: !!k.writable }));
  const balances = (list) => (list || []).map((b) => ({
    key: keys[b.accountIndex]?.pubkey ?? null,
    mint: b.mint,
    owner: b.owner ?? null,
    amount: b.uiTokenAmount?.amount ?? '0',
    decimals: b.uiTokenAmount?.decimals ?? 0,
  }));
  return {
    sig: tx.transaction.signatures?.[0] ?? null,
    at: Number.isFinite(tx.blockTime) ? tx.blockTime * 1000 : null,
    err: tx.meta.err ?? null,
    keys,
    pre: balances(tx.meta.preTokenBalances),
    post: balances(tx.meta.postTokenBalances),
  };
}

const total = (list) => list.reduce((s, b) => s + big(b.amount), 0n);

// Did any account's LP balance change? An account missing on one side holds 0 there.
function balancesMoved(pre, post) {
  const left = new Map(pre.map((b) => [b.key, big(b.amount)]));
  for (const b of post) {
    if ((left.get(b.key) ?? 0n) !== big(b.amount)) return true;
    left.delete(b.key);
  }
  return [...left.values()].some((v) => v !== 0n);
}

function vaultSide(t, vault) {
  const a = t.pre.find((b) => b.key === vault);
  const b = t.post.find((x) => x.key === vault);
  if (!vault || (!a && !b)) return { solBefore: null, solAfter: null, solOut: null };
  const scale = 10 ** (a ?? b).decimals;
  const before = big(a?.amount);
  const after = big(b?.amount);
  return { solBefore: Number(before) / scale, solAfter: Number(after) / scale, solOut: Number(before - after) / scale };
}

// One transaction that touched a pool's LP mint. pool = {creator, lpMint, solVault}; supplyBefore is
// the LP mint supply before it (raw units) or null. Null for a failed transaction.
export function classifyLiquidityTx(tx, pool, supplyBefore = null) {
  const t = normalizeTx(tx);
  if (!t || t.err) return null;
  const signers = t.keys.filter((k) => k.signer).map((k) => k.pubkey);
  const pre = t.pre.filter((b) => b.mint === pool.lpMint);
  const post = t.post.filter((b) => b.mint === pool.lpMint);
  const lpDelta = Number(total(post) - total(pre));
  const kind = lpDelta > 0 ? 'add' : lpDelta < 0 ? 'remove' : balancesMoved(pre, post) ? 'transfer' : 'other';
  const lpShare = supplyBefore > 0 ? Math.abs(lpDelta) / supplyBefore : null;
  const { solBefore, solAfter, solOut } = vaultSide(t, pool.solVault);
  let sellInTx = false;
  if (kind === 'remove') sellInTx = lpShare === null || !(solBefore > 0) ? null : solOut / solBefore - lpShare > SELL_GAP;
  return {
    sig: t.sig,
    at: t.at,
    kind,
    signers,
    feePayer: t.keys[0]?.pubkey ?? null,
    byCreator: !!pool.creator && signers.includes(pool.creator),
    lpDelta,
    lpShare,
    solBefore,
    solAfter,
    solOut,
    sellInTx,
  };
}

const supplyMoved = (supply, ref) => Math.abs(supply - ref) >= Math.max(1, LP_MOVE * ref);

// Should this watch read trigger a read of the LP mint's new transactions? Once a pool has a pull its
// vault stays near empty, so only LP changes count.
export function needsRead(p, read) {
  if (!watched(p) || !read) return false;
  const c = p.chain;
  if (!Number.isFinite(c.lpSupplyNow) || supplyMoved(read.lpSupply, c.lpSupplyNow)) return true;
  return !p.pull && c.peakSol > 0 && read.sol < EMPTY * c.peakSol;
}

// Sold out: the vault under 5% of the peak on two reads in a row, with no LP change.
export function emptiedCheck(p, read, prevRead) {
  if (!watched(p) || !read || !prevRead || p.pull || !OPEN.has(p.status)) return false;
  const c = p.chain;
  if (!(c.peakSol > 0) || !Number.isFinite(c.lpSupplyNow)) return false;
  if (read.lpSupply !== prevRead.lpSupply || supplyMoved(read.lpSupply, c.lpSupplyNow)) return false;
  return read.sol < EMPTY * c.peakSol && prevRead.sol < EMPTY * c.peakSol;
}

// Share of the LP mint supply at the flag that has been removed since (negative after adds).
export function lpDownPct(p) {
  const a = p.chain?.lpSupplyAtFlag;
  const b = p.chain?.lpSupplyNow;
  return Number.isFinite(a) && a > 0 && Number.isFinite(b) ? 1 - b / a : null;
}

// A pull: a remove after the flag that leaves the vault under 5% of the reference SOL (the larger of
// the peak since the flag and the SOL before the first remove after the flag), or leaves no LP and
// takes SOL. A remove from a vault already under 5% is not one: selling emptied it first. A remove
// that moves no SOL is the holder burning LP (a withdraw always moves the vault): the SOL stays.
function isPull(p, e) {
  const first = p.liq.find((x) => x.kind === 'remove' && x.at >= p.flaggedAt);
  const ref = Math.max(p.chain.peakSol ?? 0, first?.solBefore ?? 0);
  if (ref > 0 && e.solBefore !== null && e.solBefore < EMPTY * ref) return false;
  return (ref > 0 && e.solAfter !== null && e.solAfter < EMPTY * ref) || (e.lpShare >= 1 && e.solOut > 0);
}

function shapeOf(p, e) {
  if (e.sellInTx) return 'withdraw + sell';
  if (e.lpShare === null) return null;
  const before = p.liq.slice(0, p.liq.indexOf(e));
  return before.some((x) => x.kind === 'remove' && x.at >= p.flaggedAt && x.lpShare >= STEP) ? 'in steps' : 'withdraw';
}

// Adds classified transactions to p.liq in block order and decides the pull. Mutates p, returns
// {events}. opts.lastSig and opts.lpSupply come from readLiquidity. opts.backfill: history read
// after the fact, so no seenAt, and a pull taken from v1 may be replaced. A pool whose pull came
// from v1 is always read that way: that pull was never read on Solana.
export function applyLiquidity(p, classified, now, { lastSig, lpSupply, backfill = false } = {}) {
  const c = (p.chain ||= {});
  p.liq ||= [];
  const replay = backfill || (!!p.pull && p.pull.source !== 'chain');
  const ordered = classified.filter(Boolean).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const known = new Set(p.liq.map((e) => e.sig));
  const fresh = [];
  for (const x of ordered) {
    if (known.has(x.sig)) continue;
    known.add(x.sig);
    const { sig, at, ...rest } = x;
    fresh.push({ sig, at, seenAt: replay || !(at >= p.flaggedAt) ? null : now, ...rest });
  }
  p.liq.push(...fresh);
  p.liq.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));

  const events = [];
  const emit = (type, e, extra = {}) => events.push({
    type, t: now, pool: p.pool, symbol: p.symbol, sig: e.sig, at: e.at, signers: e.signers, byCreator: e.byCreator, solOut: e.solOut, lpShare: e.lpShare, ...extra,
  });
  const mayPull = !p.lpBurned && !p.seenEmpty && (replay ? p.pull?.source !== 'chain' : !p.pull && OPEN.has(p.status));
  for (const e of fresh) {
    if (!(e.at >= p.flaggedAt)) continue; // before the flag: history only
    if (e.kind === 'add') {
      if (!e.byCreator) emit('outside_add', e);
      continue;
    }
    if (e.kind !== 'remove') continue;
    const pull = p.pull?.source === 'chain' ? p.pull : null;
    if (pull && e.at >= pull.at && e.at - pull.at <= FOLLOW_MS) {
      pull.followUps.push({ sig: e.sig, at: e.at, solOut: e.solOut });
      emit('follow_up', e);
    } else if (!pull && mayPull && (p.stoppedAt == null || e.at <= p.stoppedAt) && isPull(p, e)) {
      p.pull = {
        at: e.at, seenAt: e.seenAt, sig: e.sig, signers: e.signers, feePayer: e.feePayer, byCreator: e.byCreator,
        solOut: e.solOut, shape: shapeOf(p, e), followUps: [], source: 'chain',
      };
      p.status = 'pulled';
      emit('pull', e, { shape: p.pull.shape });
    } else {
      emit('lp_change', e);
    }
  }

  const newest = lastSig ?? ordered.at(-1)?.sig;
  if (newest) c.lastSig = newest;
  if (Number.isFinite(lpSupply)) c.lpSupplyNow = lpSupply;
  else if (Number.isFinite(c.lpSupplyNow)) c.lpSupplyNow += fresh.reduce((s, e) => s + e.lpDelta, 0);
  return { events };
}

// Signatures of an LP mint, newest first, paging back with 'before' until 'until' or the start.
export async function liquiditySignatures(rpc, lpMint, { until = null, before = null, limit = 1000, lane = 'bg' } = {}) {
  const out = [];
  for (let cursor = before, page = 0; page < MAX_PAGES; page++) {
    const opts = { limit, commitment: 'confirmed' };
    if (cursor) opts.before = cursor;
    if (until) opts.until = until;
    const list = (await rpc('getSignaturesForAddress', [lpMint, opts], { lane })) || [];
    for (const s of list) out.push({ signature: s.signature, blockTime: s.blockTime ?? null, err: s.err ?? null });
    if (list.length < limit) return out;
    cursor = list[list.length - 1].signature;
  }
  throw new Error(`over ${MAX_PAGES} pages of signatures for ${lpMint}`);
}

// Version 1 is allowed: pump.fun's migrations are version-1 transactions, and the RPC refuses them
// to a client that allows only version 0. Legacy and v0 replies are unchanged.
export const getTx = (rpc, sig, { lane = 'bg' } = {}) =>
  rpc('getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }], { lane });

// The LP mint's transactions since chain.lastSig, classified oldest first, with the LP supply
// carried forward from chain.lpSupplyNow. Without both, the whole history is read from the pool's
// creation, when the supply was 0. Stops before a transaction the RPC cannot return yet.
export async function readLiquidity(rpc, p, { lane = 'bg' } = {}) {
  const c = p.chain;
  const fromStart = !c.lastSig || !Number.isFinite(c.lpSupplyNow);
  const sigs = await liquiditySignatures(rpc, c.lpMint, { until: fromStart ? null : c.lastSig, lane });
  const pool = { creator: c.creator, lpMint: c.lpMint, solVault: c.solVault };
  let lpSupply = fromStart ? 0 : c.lpSupplyNow;
  let lastSig = fromStart ? null : c.lastSig;
  const entries = [];
  for (const s of sigs.reverse()) {
    if (!s.err) {
      const tx = await getTx(rpc, s.signature, { lane });
      if (!tx) break;
      const e = classifyLiquidityTx(tx, pool, lpSupply);
      if (e) {
        entries.push(e);
        lpSupply += e.lpDelta;
      }
    }
    lastSig = s.signature;
  }
  return { entries, lastSig, lpSupply };
}
