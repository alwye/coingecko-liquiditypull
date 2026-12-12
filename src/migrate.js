// v1 pool records to the v2 shape, and v2 records to the current pull rule. Pure: the input is left alone.
// A v2 record (ruleVersion 1) comes back as it was, with any missing default filled in.
import { historyFromCreation, pullBeforeFlag } from './chain.js';
import { lpHistory, lpState, mintSupplyFromPool } from './lpstate.js';

const DROPPED = ['seenDrained', 'paper', 'paperNow', 'paperResult'];

const CHAIN = {
  creator: null, canonical: null, lpMint: null, solVault: null, solIsBase: null, coinCreator: null,
  lpSupplyAtFlag: null, lpSupplyNow: null, solAtFlag: null, peakSol: null, solNow: null, solAt: null, lastSig: null,
};

const fill = (v, dflt) => (v === undefined ? dflt : v);

// The earliest flag time in a data folder. That scan's flag times are a server start.
export function firstScanAt(pools) {
  const t = pools.map((p) => p?.flaggedAt).filter(Number.isFinite);
  return t.length ? t.reduce((a, b) => Math.min(a, b)) : null;
}

// LP mint supply at the flag from a v1 record's lp_supply: pump.fun pools burned theirs; a wallet pool's is 0
// at the 100 locked units and else not known (lp_supply - 100 counts LP burnt too). The backfill's history
// from creation gives it (src/chain.js applyLiquidity).
function mintSupply(c) {
  if (!Number.isFinite(c.lpSupply)) return null;
  return c.canonical ? 0 : mintSupplyFromPool(c.lpSupply);
}

function chainV2(c) {
  const { sol, ...rest } = c;
  const solAtFlag = fill(c.solAtFlag, Number.isFinite(sol) ? sol : null);
  return { ...CHAIN, ...rest, lpSupplyAtFlag: fill(c.lpSupplyAtFlag, mintSupply(c)), solAtFlag, peakSol: fill(c.peakSol, solAtFlag) };
}

// v1 'drained' meant the SOL left. With a time it becomes a pull, to be re-read on Solana
// (how 'emptied' only meant that no remove event was found yet). pump.fun pools cannot be
// pulled, so theirs was emptied by sells.
function statusV2(p) {
  const out = {
    status: p.status,
    pull: fill(p.pull, null),
    emptiedAt: fill(p.emptiedAt, null),
    stoppedAt: fill(p.stoppedAt, p.status === 'stopped' ? p.last?.at ?? null : null),
  };
  if (p.status !== 'drained') return out;
  const at = Number.isFinite(p.drain?.at) ? p.drain.at : null;
  if (at === null) return { ...out, status: 'emptied' };
  if (p.chain?.canonical) return { ...out, status: 'emptied', emptiedAt: at };
  return {
    ...out,
    status: 'pulled',
    pull: { at, seenAt: null, sig: p.drain.tx || null, signers: null, feePayer: null, byCreator: null, solOut: null, shape: null, followUps: [], source: 'v1' },
  };
}

// ctx.firstScanAt: firstScanAt() of the data folder (null for an empty one). Pools flagged in that scan
// are late flags. Without it no late flag could be marked, so it is required.
export function migrateV1(p, ctx) {
  if (ctx === null || typeof ctx !== 'object' || !('firstScanAt' in ctx)) {
    throw new TypeError('migrateV1: ctx must be {firstScanAt}');
  }
  const r = structuredClone(p);
  const seenDrained = r.seenDrained;
  for (const k of DROPPED) delete r[k];
  const c = r.chain || null;
  return {
    ...r,
    ruleVersion: fill(r.ruleVersion, 1),
    walletMade: fill(r.walletMade, c ? !c.canonical : null),
    lpBurned: fill(r.lpBurned, !!c?.canonical),
    coldStart: fill(r.coldStart, Number.isFinite(ctx?.firstScanAt) && r.flaggedAt === ctx.firstScanAt),
    seenEmpty: fill(r.seenEmpty, !!seenDrained),
    chain: c && chainV2(c),
    sol: fill(r.sol, []),
    liq: fill(r.liq, []),
    ...statusV2(r),
  };
}

const sameFollowUps = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

// A v2 record whose creator withdrew before the flag keeps the pull read from its history. Records saved
// by the rule before src/lpstate.js took the last remove that left no LP, which can be a crumb taken
// minutes after the main withdraw; src/chain.js pullBeforeFlag now takes the withdraw that emptied the
// vault (and never an LP burn). The pull is picked again from the stored history. Returns the record with the new pull and
// changedAt (when now is given), or the same record when nothing changes.
export function migrateV2(p, { now = null } = {}) {
  const q = p?.pull;
  if (p?.status !== 'pulled' || !p.seenEmpty || q?.source !== 'chain' || q.seenAt != null || !(q.at < p.flaggedAt)) return p;
  const next = pullBeforeFlag(p);
  if (!next || (next.sig === q.sig && next.at === q.at && next.shape === q.shape && sameFollowUps(next.followUps, q.followUps))) return p;
  return { ...p, pull: next, ...(Number.isFinite(now) ? { changedAt: now } : {}) };
}

// Does the record's stored LP history from creation show what src/tracker.js settleBurnt marks LP burned:
// no LP in supply at the flag, and under 95% of it withdrawn, or no withdraw that took the SOL?
function burnShown(p) {
  if (!historyFromCreation(p)) return false;
  const before = (p.liq || []).filter((e) => e && e.at < p.flaggedAt);
  const atFlag = before.reduce((n, e) => n + (e.lpDelta ?? 0), 0);
  const lp = lpState({ lpSupply: null, mintSupply: atFlag, history: lpHistory(before, { complete: true, start: 0 }) });
  return lp.whole && atFlag === 0 && (lp.state === 'burned' || (lp.state === 'withdrawn' && !pullBeforeFlag(p)));
}

// A wallet-made record marked LP burned by the rule before src/lpstate.js (no LP in supply and lp_supply
// above the 100 locked units at the flag) was never settled by its LP history: it can be a pull after a
// small burn. Unless its stored history from creation shows the burn, it goes back to unsettled: out of
// the counts, not called LP burned, and the tracker reads its history (Tracker.settleBurnt), which also
// gives lp_supply at the flag (poolLp null). Returns the record changed, with changedAt when now is given,
// or the same record.
export function migrateLpBurned(p, { now = null } = {}) {
  const c = p?.chain;
  if (p?.walletMade !== true || !p.lpBurned || !c?.lpMint || c.canonical) return p;
  // Saved while unsettled by a build that also set lpBurned: unsettled only.
  if (c.lpUnsettled) return { ...p, lpBurned: false, ...(Number.isFinite(now) ? { changedAt: now } : {}) };
  if (burnShown(p)) return p;
  return { ...p, lpBurned: false, chain: { ...c, lpUnsettled: { poolLp: null, tries: 0 } }, ...(Number.isFinite(now) ? { changedAt: now } : {}) };
}
