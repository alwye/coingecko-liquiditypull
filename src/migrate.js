// v1 pool records to the v2 shape. Pure: the input is left alone. A v2 record (ruleVersion 1)
// comes back as it was, with any missing default filled in.

const LOCKED_LP = 100; // LP units a wallet-made pool locks at creation; they are never minted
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

// LP mint supply from the pool's lp_supply. pump.fun pools burned theirs.
function mintSupply(c) {
  if (!Number.isFinite(c.lpSupply)) return null;
  return c.canonical ? 0 : Math.max(0, c.lpSupply - LOCKED_LP);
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
