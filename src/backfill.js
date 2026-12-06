// Backfill: a pool's whole LP-mint history read on Solana and applied as history (no seenAt), for pulls
// taken from v1 (never read on Solana) and for flagged wallet-made pools whose history was never read.
import { applyLiquidity, readLiquidity } from './chain.js';
import { sleep as defaultSleep } from './util.js';

const OPEN = new Set(['trading', 'quiet']);
const FOLLOW_MS = 10 * 60_000;
const FOLLOW_MARGIN_MS = 60_000; // a remove at 9:59 after the pull is read a few seconds later
const GAP_MS = 500; // at most 2 requests a second
const SAME_TIME_MS = 60_000;

// Pools the watch reads: trading or quiet, and pools pulled in the last 10 min (for follow-ups).
export function followed(p, now) {
  if (OPEN.has(p?.status)) return true;
  if (p?.status !== 'pulled' || !p.pull) return false;
  const t = p.pull.at ?? p.pull.seenAt;
  return Number.isFinite(t) && now - t <= FOLLOW_MS + FOLLOW_MARGIN_MS;
}

const readable = (p) => !!(p?.chain?.lpMint && p.chain.solVault);
const v1Pull = (p) => p.status === 'pulled' && p.pull?.source === 'v1' && !Array.isArray(p.pull.signers);

// (a) pulls taken from v1, except pools seen empty or with LP burned; (b) flagged wallet-made pools the
// watch does not follow whose LP history was never read, except pools seen empty. Newest flags first.
export function backfillTargets(pools, now) {
  return pools
    .filter((p) => readable(p) && !p.seenEmpty && !followed(p, now))
    .filter((p) => (v1Pull(p) ? !p.lpBurned : p.walletMade === true && !p.chain.lastSig))
    .sort((a, b) => (b.flaggedAt ?? 0) - (a.flaggedAt ?? 0));
}

// The whole history from the pool's creation, or null when the read stopped short of the newest
// signature (the RPC could not return a transaction yet).
export async function readWhole(rpc, p) {
  let newest;
  const spy = async (method, params, opts) => {
    const out = await rpc(method, params, opts);
    if (method === 'getSignaturesForAddress' && newest === undefined) newest = out?.[0]?.signature ?? null;
    return out;
  };
  const r = await readLiquidity(spy, { ...p, chain: { ...p.chain, lastSig: null, lpSupplyNow: null } }, { lane: 'bg' });
  return newest && r.lastSig === newest ? r : null;
}

// Did a remove before the flag take the LP supply to 0? Then the pool was withdrawn when flagged.
function withdrawnBeforeFlag(p) {
  let supply = 0;
  for (const e of p.liq || []) {
    supply += e.lpDelta ?? 0;
    if (e.kind === 'remove' && e.at < p.flaggedAt && supply <= 0) return true;
  }
  return false;
}

const key = (p) => JSON.stringify([p.status, p.pull, p.seenEmpty, p.emptiedAt, p.liq?.length ?? 0]);

// Applies a whole history to p (mutates it). Returns what happened to a v1 pull: 'confirmed' (the
// chain pull has its signature, or its time when v1 had none), 'changed', 'alreadyEmpty' or 'emptied'.
// For a pool without one: 'pullFound' when the history shows a pull after the flag, else 'read'.
export function applyHistory(p, r, now) {
  const before = key(p);
  const v1 = v1Pull(p) ? p.pull : null;
  const hadPull = p.pull?.source === 'chain';
  applyLiquidity(p, r.entries, now, { lastSig: r.lastSig, lpSupply: r.lpSupply, backfill: true });
  let outcome = 'read';
  if (v1 && p.pull?.source === 'chain') {
    const same = v1.sig ? v1.sig === p.pull.sig : Math.abs(v1.at - p.pull.at) <= SAME_TIME_MS;
    outcome = same ? 'confirmed' : 'changed';
  } else if (v1 && withdrawnBeforeFlag(p)) {
    p.seenEmpty = true;
    outcome = 'alreadyEmpty';
  } else if (v1) {
    p.status = 'emptied';
    p.emptiedAt = v1.at ?? v1.seenAt ?? null;
    p.pull = null;
    outcome = 'emptied';
  } else if (!hadPull && p.pull?.source === 'chain') {
    p.emptiedAt = null; // a pool v1 had as emptied: the SOL left in a pull
    outcome = 'pullFound';
  }
  if (key(p) !== before) p.changedAt = now;
  return { outcome, v1 };
}

// At least gapMs between the starts of two requests; throws once stop() says so.
function paced(rpc, gapMs, sleep, stop) {
  let next = 0;
  return async (method, params, opts) => {
    if (stop()) throw new Error('backfill stopped');
    const t = Date.now();
    const at = Math.max(t, next);
    next = at + gapMs;
    if (at > t) await sleep(at - t);
    if (stop()) throw new Error('backfill stopped');
    return rpc(method, params, opts);
  };
}

// Reads and applies each target in turn and saves it at once. A failed or partial read changes
// nothing; the pool is read again on the next run. History found here goes to the pool records only.
// sigChanged and timeChanged count v1 pulls whose signature or time the chain pull changed (a confirmed
// pull keeps v1's signature but can move: v1 timed some drains by a later remove), maxShiftS the largest move.
export async function backfill({ store, rpc, now = Date.now, log, pools = null, gapMs = GAP_MS, sleep = defaultSleep, stop = () => false, onPool = () => {} }) {
  const targets = pools ?? backfillTargets(store.all(), now());
  const report = {
    pools: targets.length, read: 0, failed: 0, partial: 0, v1Pulls: 0, confirmed: 0, changed: 0, sigChanged: 0, timeChanged: 0, maxShiftS: 0,
    emptied: 0, alreadyEmpty: 0, pullFound: 0, chainPulls: 0, byCreator: 0, stopped: false, items: [],
  };
  const call = paced(rpc, gapMs, sleep, stop);
  for (const p of targets) {
    if (stop()) {
      report.stopped = true;
      break;
    }
    let r = null;
    try {
      r = await readWhole(call, p);
    } catch (e) {
      if (stop()) {
        report.stopped = true;
        break;
      }
      report.failed++;
      log?.warn('backfill read failed', p.pool, e);
      onPool({ pool: p.pool, outcome: 'failed' });
      continue;
    }
    if (!r) {
      report.partial++;
      onPool({ pool: p.pool, outcome: 'partial' });
      continue;
    }
    report.read++;
    const { outcome, v1 } = applyHistory(p, r, now());
    store.save(p);
    const item = { pool: p.pool, symbol: p.symbol, outcome, status: p.status };
    if (v1) {
      report.v1Pulls++;
      item.v1 = { at: v1.at, sig: v1.sig };
    }
    if (outcome !== 'read') report[outcome]++;
    if (outcome === 'confirmed' || outcome === 'changed') {
      if (v1.sig && v1.sig !== p.pull.sig) report.sigChanged++;
      if (Number.isFinite(v1.at) && v1.at !== p.pull.at) {
        report.timeChanged++;
        report.maxShiftS = Math.max(report.maxShiftS, Math.abs(p.pull.at - v1.at) / 1000);
      }
    }
    if (p.pull?.source === 'chain') {
      report.chainPulls++;
      if (p.pull.byCreator === true) report.byCreator++;
      item.chain = { at: p.pull.at, sig: p.pull.sig, byCreator: p.pull.byCreator, solOut: p.pull.solOut, shape: p.pull.shape };
    }
    report.items.push(item);
    onPool(item);
  }
  return report;
}
