// Chain watch, liquidity transactions and pulls, read from Solana. Pure functions, plus thin IO
// helpers that take an injected rpc(method, params, {lane}).
import { b58decode, PUMP_AMM } from './solana.js';
import { burntLp, isWithdraw, lpHistory, netWithdrawn, PULLED_SHARE, withdrawnLp } from './lpstate.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const EMPTY = 0.05; // a vault under 5% of the reference SOL is empty
const LP_MOVE = 0.01; // an LP supply change of 1% or more calls for a transaction read
const SELL_GAP = 0.01; // SOL share out above the LP share by more than 1 point: a sell in the same transaction
const STEP = 0.05; // an earlier remove of 5% or more of the LP makes a pull 'in steps'
const FOLLOW_MS = 10 * 60_000;
const MAX_PAGES = 20;
const TRANSFERS_KEPT = 200; // transfers change no figure: only the newest are kept
const OPEN = new Set(['trading', 'quiet']);
const WITHDRAW_IX = Buffer.from([183, 18, 70, 156, 148, 109, 161, 34]); // PumpSwap's withdraw: sha256('global:withdraw')[0..8]
const CREATE_IX = Buffer.from([233, 146, 209, 142, 207, 104, 64, 188]); // PumpSwap's create_pool: sha256('global:create_pool')[0..8]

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
    withdraws: pumpCalls(msg, tx.meta, keys, WITHDRAW_IX),
    creates: pumpCalls(msg, tx.meta, keys, CREATE_IX),
    minted: mintedBy(msg, tx.meta),
  };
}

const allInstructions = (msg, meta) => [...msg.instructions, ...meta.innerInstructions.flatMap((x) => x?.instructions || [])];
const hasInstructions = (msg, meta) => Array.isArray(msg.instructions) && Array.isArray(meta.innerInstructions);

// Each PumpSwap instruction of one kind (withdraw, create_pool) in the transaction, top level or inner:
// {accounts, lpIn}. lpIn: a withdraw's lp_token_amount_in (u64 after the discriminator; its data is the
// discriminator and 3 u64), the LP it burns, else null. Null when the reply holds no instructions (trimmed
// replies): then the SOL vault tells a withdraw from a burn, and the signer tells the creation.
function pumpCalls(msg, meta, keys, disc) {
  if (!hasInstructions(msg, meta)) return null;
  const key = (k) => (typeof k === 'number' ? keys[k]?.pubkey ?? null : k);
  const out = [];
  for (const ix of allInstructions(msg, meta)) {
    const program = ix?.programId ?? key(ix?.programIdIndex);
    if (program !== PUMP_AMM || typeof ix.data !== 'string' || !Array.isArray(ix.accounts)) continue;
    let data;
    try {
      data = b58decode(ix.data);
    } catch {
      continue;
    }
    if (!(data.length >= 8 && data.subarray(0, 8).equals(disc))) continue;
    const lpIn = disc === WITHDRAW_IX && data.length >= 32 ? data.readBigUInt64LE(8) : null;
    out.push({ accounts: ix.accounts.map(key), lpIn });
  }
  return out;
}

// LP minted in the transaction per mint (jsonParsed SPL Token and Token-2022 mintTo / mintToChecked, as
// PumpSwap's create_pool and deposit mint it), or null when the reply holds no instructions.
function mintedBy(msg, meta) {
  if (!hasInstructions(msg, meta)) return null;
  const out = new Map();
  for (const ix of allInstructions(msg, meta)) {
    const p = ix?.parsed;
    if (!(p?.type === 'mintTo' || p?.type === 'mintToChecked') || typeof p.info?.mint !== 'string') continue;
    const amount = p.info.amount ?? p.info.tokenAmount?.amount;
    if (isRaw(amount)) out.set(p.info.mint, (out.get(p.info.mint) ?? 0n) + BigInt(amount));
  }
  return out;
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
  const delta = total(post) - total(pre);
  const lpDelta = Number(delta);
  const mine = (list) => (Array.isArray(list) ? list.filter((x) => x.accounts.includes(pool.lpMint)) : null);
  const [withdraws, creates] = [mine(t.withdraws), mine(t.creates)];
  // A create_pool that burns all the LP it minted in the same transaction (a lock at launch) moves no LP
  // on the whole: it is still the creation, an add.
  const kind = lpDelta > 0 || (lpDelta === 0 && creates?.length) ? 'add' : lpDelta < 0 ? 'remove' : balancesMoved(pre, post) ? 'transfer' : 'other';
  const lpShare = supplyBefore > 0 ? Math.abs(lpDelta) / supplyBefore : null;
  const { solBefore, solAfter, solOut } = vaultSide(t, pool.solVault);
  let sellInTx = false;
  if (kind === 'remove') sellInTx = lpShare === null || !(solBefore > 0) ? null : solOut / solBefore - lpShare > SELL_GAP;
  const out = {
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
  // A remove is a PumpSwap withdraw (the liquidity left) or an SPL burn of LP tokens (it stays, locked).
  if (kind === 'remove' && withdraws) out.withdraw = withdraws.length > 0;
  // An add is the pool's creation (src/lpstate.js lpHistory) or a deposit.
  if (kind === 'add' && creates) out.create = creates.length > 0;
  // LP burnt by an SPL burn in the same transaction as a withdraw or the creation: what PumpSwap minted, less
  // what its withdraws took back (each withdraw's lp_token_amount_in), less the LP delta. Only set when above 0.
  const burnt = lpBurntWith(kind, delta, withdraws, t.minted?.get(pool.lpMint));
  if (burnt > 0n) out.lpBurnt = Number(burnt);
  return out;
}

function lpBurntWith(kind, delta, withdraws, minted) {
  if (kind === 'remove' && withdraws?.length) {
    if (withdraws.some((x) => x.lpIn === null)) return 0n; // an amount not read: the whole delta is withdrawn
    const burnt = (minted ?? 0n) - withdraws.reduce((n, x) => n + x.lpIn, 0n) - delta;
    return burnt > -delta ? -delta : burnt;
  }
  if (kind === 'add' && minted !== undefined && !withdraws?.length) return minted - delta;
  return 0n;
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

// Share of the LP mint supply at the flag that has been withdrawn since (negative after adds). LP tokens
// burnt since the flag lower the supply but take no liquidity out, so they are added back.
export function lpDownPct(p) {
  const a = p.chain?.lpSupplyAtFlag;
  const b = p.chain?.lpSupplyNow;
  if (!(Number.isFinite(a) && a > 0 && Number.isFinite(b))) return null;
  const burnt = (p.liq || []).filter((e) => e && e.at >= p.flaggedAt).reduce((s, e) => s + burntLp(e), 0);
  return 1 - (b + burnt) / a;
}

// A withdraw that leaves no LP in supply and takes SOL. LP burnt before it keeps its share of the SOL in
// the pool, locked: a pull by this clause only when it took 95% or more of the LP it and those burns held,
// so under 5% of the SOL stays (src/lpstate.js PULLED_SHARE).
function tookTheRest(liq, e) {
  if (!(isWithdraw(e) && e.lpShare >= 1 && e.solOut > 0)) return false;
  // Burns before it, and any in its own transaction (entry.lpBurnt).
  const burnt = liq.filter((x) => x !== e && x.at <= e.at).reduce((n, x) => n + burntLp(x), burntLp(e));
  const took = withdrawnLp(e);
  return took > 0 && took >= PULLED_SHARE * (took + burnt);
}

// A pull: a withdraw after the flag that leaves the vault under 5% of the reference SOL (the larger of
// the peak since the flag and the SOL before the first withdraw after the flag), or leaves no LP and
// takes SOL (tookTheRest). A withdraw from a vault already under 5% is not one: selling emptied it first.
// An SPL burn of LP is never one, nor is it the first withdraw: it moves no SOL, which stays in the pool,
// locked.
function isPull(p, e) {
  if (!isWithdraw(e)) return false;
  const first = p.liq.find((x) => isWithdraw(x) && x.at >= p.flaggedAt);
  const ref = Math.max(p.chain.peakSol ?? 0, first?.solBefore ?? 0);
  if (ref > 0 && e.solBefore !== null && e.solBefore < EMPTY * ref) return false;
  if (ref > 0 && e.solAfter !== null && e.solAfter < EMPTY * ref) return true;
  return tookTheRest(p.liq, e);
}

// An earlier withdraw of 5% or more since `from` (the flag) makes the pull 'in steps'. A burn is no step.
function shapeOf(p, e, from = p.flaggedAt) {
  if (e.sellInTx) return 'withdraw + sell';
  if (e.lpShare === null) return null;
  const before = p.liq.slice(0, p.liq.indexOf(e));
  return before.some((x) => isWithdraw(x) && x.at >= from && x.lpShare >= STEP) ? 'in steps' : 'withdraw';
}

const pullOf = (e, shape) => ({
  at: e.at, seenAt: e.seenAt ?? null, sig: e.sig, signers: e.signers, feePayer: e.feePayer, byCreator: e.byCreator,
  solOut: e.solOut, shape, followUps: [], source: 'chain',
});

// Transactions read newest first (the newest signatures of an LP mint), classified oldest first with the
// LP mint supply before each, counted back from the supply now. start: the supply before the oldest one
// read, 0 when it is the pool's creation.
export function classifyNewest(txs, pool, supplyNow) {
  let after = Number.isFinite(supplyNow) ? supplyNow : 0;
  const entries = [];
  for (const tx of txs || []) {
    const e = classifyLiquidityTx(tx, pool, null);
    if (!e) continue;
    const before = after - e.lpDelta;
    entries.push(classifyLiquidityTx(tx, pool, before));
    after = before;
  }
  return { entries: entries.reverse(), start: after };
}

// The record's pull rule on a few classified transactions (the check's pull read), oldest first: the
// pull, and later removes within 10 min as follow-ups. Removes before flaggedAt do not count. When the
// pull is the oldest transaction read, earlier steps are not known, so only 'withdraw + sell' is said.
export function findPull(entries, { flaggedAt = -Infinity, peakSol = null } = {}) {
  const q = { flaggedAt, chain: { peakSol }, liq: entries.filter(Boolean).sort((a, b) => (a.at ?? 0) - (b.at ?? 0)) };
  let pull = null;
  for (const e of q.liq) {
    if (e.kind !== 'remove' || !(e.at >= flaggedAt)) continue;
    if (pull) {
      if (e.at - pull.at <= FOLLOW_MS) pull.followUps.push({ sig: e.sig, at: e.at, solOut: e.solOut });
    } else if (isPull(q, e)) {
      pull = { ...pullOf(e, e.sellInTx || q.liq[0] !== e ? shapeOf(q, e) : null), lpShare: e.lpShare };
    }
  }
  return pull;
}

// A pool withdrawn before its flag, from its history from creation: no LP in supply at the flag, and
// withdraws (not burns) took 95% or more of the LP (lpstate.js PULLED_SHARE; the creator's and other
// wallets' withdraws each count less what they deposited after the creation, as in lpState). The pull is a
// withdraw the record's rule would take after a flag: the first that left the vault under 5% of the most
// SOL it held before a withdraw, else one that took the rest of the LP (tookTheRest). None of them, no pull: SOL that no withdraw took stays in the
// pool. It has no seenAt (the record never saw it happen); its steps are withdraws in the 10 min before
// it, its follow-ups later removes within 10 min.
export function pullBeforeFlag(p) {
  const before = [];
  for (const e of p.liq || []) {
    if (!(e.at < p.flaggedAt)) break;
    before.push(e);
  }
  const supply = before.reduce((s, e) => s + (e.lpDelta ?? 0), 0);
  const withdraws = before.filter(isWithdraw);
  if (supply > 0 || !withdraws.length) return null;
  const h = lpHistory(before);
  const out = netWithdrawn(h);
  if (!(out > 0 && out / (out + h.burnt) >= PULLED_SHARE)) return null;
  const ref = Math.max(...withdraws.map((e) => e.solBefore ?? 0));
  const sold = (e) => ref > 0 && e.solBefore !== null && e.solBefore < EMPTY * ref; // selling emptied it first
  const emptied = withdraws.find((e) => !sold(e) && ref > 0 && e.solAfter !== null && e.solAfter < EMPTY * ref);
  const pick = emptied ?? withdraws.find((e) => !sold(e) && tookTheRest(before, e));
  if (!pick) return null;
  const pull = pullOf({ ...pick, seenAt: null }, shapeOf(p, pick, pick.at - FOLLOW_MS));
  for (const e of before) {
    if (e.kind === 'remove' && e.at > pick.at && e.at - pick.at <= FOLLOW_MS) pull.followUps.push({ sig: e.sig, at: e.at, solOut: e.solOut });
  }
  return pull;
}

// The LP history reaches the pool's creation: read from the start, or (records written before
// historyFrom) holding a transaction from before the flag, which only a read from the start gives.
export const historyFromCreation = (p) => p.chain?.historyFrom === 'creation' || (p.liq || []).some((e) => e.at < p.flaggedAt);

// Adds classified transactions to p.liq in block order and decides the pull. Mutates p, returns
// {events}. opts.lastSig, lpSupply, fromStart, done and other come from readLiquidity. opts.backfill:
// history read after the fact, so no seenAt, and a pull taken from v1 may be replaced. A pool whose pull
// came from v1 is always read that way: that pull was never read on Solana. Transactions that move no LP
// are not kept, only counted (chain.otherTxs).
export function applyLiquidity(p, classified, now, { lastSig, lpSupply, backfill = false, fromStart = false, done = false, other = 0 } = {}) {
  const c = (p.chain ||= {});
  p.liq ||= [];
  const replay = backfill || (!!p.pull && p.pull.source !== 'chain');
  const ordered = classified.filter(Boolean).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const known = new Set(p.liq.map((e) => e.sig));
  const fresh = [];
  for (const x of ordered) {
    if (known.has(x.sig) || x.kind === 'other') continue;
    known.add(x.sig);
    const { sig, at, ...rest } = x;
    fresh.push({ sig, at, seenAt: replay || !(at >= p.flaggedAt) ? null : now, ...rest });
  }
  p.liq.push(...fresh);
  p.liq.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const transfers = p.liq.filter((e) => e.kind === 'transfer');
  if (transfers.length > TRANSFERS_KEPT) {
    const drop = new Set(transfers.slice(0, transfers.length - TRANSFERS_KEPT));
    p.liq = p.liq.filter((e) => !drop.has(e));
  }

  const events = [];
  const emit = (type, e, extra = {}) => events.push({
    type, t: now, pool: p.pool, symbol: p.symbol, sig: e.sig, at: e.at, signers: e.signers, byCreator: e.byCreator, solOut: e.solOut, lpShare: e.lpShare, ...extra,
  });
  // A pool whose LP history is not read yet (chain.lpUnsettled) had no LP in supply at its flag: no pull
  // from it until the history says what the LP did.
  const mayPull = !p.lpBurned && !p.seenEmpty && !c.lpUnsettled && (replay ? p.pull?.source !== 'chain' : !p.pull && OPEN.has(p.status));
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
      p.pull = pullOf(e, shapeOf(p, e));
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
  if (fromStart) c.historyFrom = 'creation';
  // A pool adopted after its LP mint moved has no supply at the flag until its history is read past it.
  if (c.historyFrom === 'creation' && c.lpSupplyAtFlag == null && (done || p.liq.at(-1)?.at >= p.flaggedAt)) {
    c.lpSupplyAtFlag = p.liq.filter((e) => e.at < p.flaggedAt).reduce((s, e) => s + (e.lpDelta ?? 0), 0);
  }
  if (other > 0 || c.otherTxs) c.otherTxs = (fromStart ? 0 : c.otherTxs ?? 0) + other;
  return { events };
}

// Signatures of an LP mint, newest first, paging back with 'before' until 'until' or the start. With
// afterSlot, it stops at the first signature in that slot or older.
export async function liquiditySignatures(rpc, lpMint, { until = null, before = null, afterSlot = null, limit = 1000, lane = 'bg' } = {}) {
  const out = [];
  for (let cursor = before, page = 0; page < MAX_PAGES; page++) {
    const opts = { limit, commitment: 'confirmed' };
    if (cursor) opts.before = cursor;
    if (until) opts.until = until;
    const list = (await rpc('getSignaturesForAddress', [lpMint, opts], { lane })) || [];
    for (const s of list) {
      if (Number.isFinite(afterSlot) && s.slot <= afterSlot) return out;
      out.push({ signature: s.signature, slot: s.slot ?? null, blockTime: s.blockTime ?? null, err: s.err ?? null });
    }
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
// creation, when the supply was 0. afterSlot: a slot where the watch read the LP supply unchanged
// (chain.lpSupplyNow), so the transactions up to it changed nothing on the whole and are not read.
// At most maxTxs transactions; stops before a transaction the RPC cannot return yet. A failed call
// after some progress returns that progress with the error, so the next read goes on from lastSig.
// Transactions that move no LP are counted in other, not returned. done: read up to the newest. unread:
// replies normalizeTx cannot read (no meta or account keys), passed over.
export async function readLiquidity(rpc, p, { lane = 'bg', afterSlot = null, maxTxs = Infinity } = {}) {
  const c = p.chain;
  const fromStart = !c.lastSig || !Number.isFinite(c.lpSupplyNow);
  const sigs = await liquiditySignatures(rpc, c.lpMint, { until: fromStart ? null : c.lastSig, afterSlot: fromStart ? null : afterSlot, lane });
  const pool = { creator: c.creator, lpMint: c.lpMint, solVault: c.solVault };
  const start = fromStart ? null : c.lastSig;
  let lpSupply = fromStart ? 0 : c.lpSupplyNow;
  let lastSig = start;
  const entries = [];
  let [other, txs, done, error, unread] = [0, 0, true, null, 0];
  for (const s of sigs.reverse()) {
    if (!s.err) {
      if (txs >= maxTxs) {
        done = false;
        break;
      }
      let tx;
      try {
        tx = await getTx(rpc, s.signature, { lane });
      } catch (e) {
        if (lastSig === start) throw e;
        [done, error] = [false, e];
        break;
      }
      if (!tx) {
        done = false;
        break;
      }
      txs++;
      const e = classifyLiquidityTx(tx, pool, lpSupply);
      if (e?.kind === 'other') other++;
      else if (e) {
        entries.push(e);
        lpSupply += e.lpDelta;
      } else if (!normalizeTx(tx)) unread++;
    }
    lastSig = s.signature;
  }
  return { entries, lastSig, lpSupply, fromStart, done, other, error, unread };
}
