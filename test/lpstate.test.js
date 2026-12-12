import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LOCKED_LP, isWithdraw, lpHistory, lpState } from '../src/lpstate.js';
import { applyLiquidity, classifyLiquidityTx, classifyNewest, findPull, lpDownPct, pullBeforeFlag } from '../src/chain.js';
import { decodePool } from '../src/solana.js';

// One real pool per case, read on 12 Dec (see _source), and the whole LP history of BKxP and 8JVS.
const LP = JSON.parse(fs.readFileSync(new URL('./fixtures/lp/cases.json', import.meta.url), 'utf8'));
const CASE = Object.fromEntries(Object.entries(LP.pools).map(([pool, x]) => [x.case, pool]));
const read = (name) => {
  const pool = CASE[name];
  const x = LP.pools[pool];
  const d = decodePool(Buffer.from(x.account.data[0], 'base64'));
  return { pool, creator: d.creator, lpMint: x.lpMint, solVault: x.solVault, lpSupply: d.lpSupply, mintSupply: Number(x.lpMintAccount.data.parsed.info.supply), sol: x.solVaultAccount.lamports / 1e9 };
};
// The LP-mint transactions newest first, as getSignaturesForAddress lists them.
const txsOf = (name) => {
  const h = LP.history[CASE[name]];
  const bySig = new Map(h.txs.map((t) => [t.transaction.signatures[0], t]));
  return h.signatures.map((s) => structuredClone(bySig.get(s.signature)));
};
const newest = (name, n) => {
  const r = read(name);
  const txs = txsOf(name);
  const { entries, start } = classifyNewest(txs.slice(0, n), r, 0);
  return { r, entries, history: lpHistory(entries, { complete: n >= txs.length, start }) };
};

test('each case from the pool account and the LP mint alone, and where the old rule went wrong', () => {
  const want = {
    open: 'open',
    openAfterBurn: 'open',
    partWithdrawn: 'open',
    withdrawnNoBurn: 'withdrawn',
    withdrawnAfterSliverBurn: 'unclear', // pulled: the history says so (below)
    allBurntWallet: 'unclear', // a burn: the history says so (below)
    allBurntPumpEmptied: 'unclear',
    dustAllBurnt: 'unclear',
  };
  for (const [name, state] of Object.entries(want)) {
    const r = read(name);
    const s = lpState(r);
    assert.equal(s.state, state, name);
    // lp_supply - 100 = LP mint supply + LP burnt.
    assert.equal(r.lpSupply - LOCKED_LP, r.mintSupply + s.burnt, name);
  }
  // The old rule (withdrawn when lp_supply <= 100) read BKxP as open: it burned 319,193 units first.
  const bkxp = read('withdrawnAfterSliverBurn');
  assert.equal(bkxp.lpSupply, 319_293);
  assert.equal(bkxp.mintSupply, 0);
  assert.ok(bkxp.lpSupply > LOCKED_LP);
  assert.equal(read('openAfterBurn').mintSupply > 0, true);
  // No reads, no answer.
  assert.equal(lpState({}).state, null);
  assert.equal(lpState({ lpSupply: 500 }).state, null);
  assert.equal(lpState({ lpSupply: 100 }).state, 'withdrawn');
});

test('BKxP, a sliver burnt then withdrawn: the whole history, the newest 3 and an earlier lp_supply all read withdrawn', () => {
  const all = newest('withdrawnAfterSliverBurn', 4);
  assert.deepEqual(all.entries.map((e) => [e.kind, e.withdraw ?? null]), [['add', null], ['remove', false], ['remove', true], ['remove', true]]);
  assert.equal(all.history.fromCreation, true);
  assert.equal(all.history.burnt, 319_193);
  assert.deepEqual(lpState({ ...all.r, mintSupply: 0, history: all.history }).state, 'withdrawn');
  // The newest 3 do not reach the creation, and the share of the LP withdrawn still decides.
  const three = newest('withdrawnAfterSliverBurn', 3);
  assert.equal(three.history.fromCreation, false);
  const s = lpState({ ...three.r, mintSupply: 0, history: three.history });
  assert.deepEqual([s.state, s.from, s.withdrawnShare > 0.9999], ['withdrawn', 'history', true]);
  // lp_supply as first seen (before any burn or withdraw) is enough without any history.
  const e = lpState({ ...all.r, mintSupply: 0, earlierLpSupply: 776_752_657_914 + LOCKED_LP });
  assert.deepEqual([e.state, e.from], ['withdrawn', 'earlier']);
  // The check's pull read on the newest 3: the 637.2 SOL withdraw, then the crumb as a follow-up.
  const pull = findPull(three.entries);
  assert.deepEqual([pull.sig.slice(0, 6), pull.solOut, pull.shape, pull.byCreator, pull.followUps.length], ['3TKNJb', 637.219494027, 'withdraw', true, 1]);
});

test('8JVS, all the LP burnt by its maker: burned from the whole history, unclear from part of it', () => {
  const all = newest('allBurntWallet', 2);
  assert.equal(all.history.fromCreation, true);
  assert.deepEqual(lpState({ ...all.r, mintSupply: 0, history: all.history }).state, 'burned');
  const one = newest('allBurntWallet', 1);
  assert.equal(one.history.fromCreation, false);
  assert.equal(lpState({ ...one.r, mintSupply: 0, history: one.history }).state, 'unclear');
  // An RPC that has dropped old transactions can answer with no signatures at all: that is no history.
  assert.equal(lpHistory([], { complete: true, start: 0 }).fromCreation, false);
  assert.equal(lpState({ ...all.r, mintSupply: 0, history: lpHistory([], { complete: true, start: 0 }) }).state, 'unclear');
  // Nor is a list whose oldest entry is not the creation.
  const tail = all.entries.slice(1);
  assert.equal(lpHistory(tail, { complete: true, start: 0 }).fromCreation, false);
  // No pull before a flag: nothing was withdrawn.
  assert.equal(pullBeforeFlag({ flaggedAt: Date.parse('2026-12-11T03:00:00Z'), chain: {}, liq: all.entries }), null);
});

test('only withdraws the creator signed count as a pull; outside deposits and withdraws net out', () => {
  const L = 1_000_100; // 1,000,000 LP units made, no LP in supply
  const add = (lpDelta, byCreator, at = 0) => ({ kind: 'add', lpDelta, byCreator, at });
  const out = (lpDelta, byCreator, withdraw = true, at = 1) => ({ kind: 'remove', lpDelta: -lpDelta, byCreator, withdraw, at });
  const burned = lpHistory([add(1_000_000, true), out(1_000_000, true, false, 1)], { complete: true, start: 0 });
  assert.equal(lpState({ lpSupply: L, mintSupply: 0, history: burned }).state, 'burned');
  // Someone else deposits 5,000,000 into the burnt pool and takes it back out: still burned, not withdrawn.
  const visited = lpHistory([add(1_000_000, true), out(1_000_000, true, false, 1), add(5_000_000, false, 2), out(5_000_000, false, true, 3)], { complete: true, start: 0 });
  assert.equal(lpState({ lpSupply: L + 5_000_000 - 5_000_000, mintSupply: 0, history: visited }).state, 'burned');
  // A withdraw by another wallet that deposited nothing: LP the creator passed on, withdrawn all the same.
  // Only a history from the creation shows that nothing was deposited; from part of it, it is not known.
  const passed = lpHistory([add(20_000_000, true), out(19_000_000, false, true, 2), out(1_000_000, true, false, 3)], { complete: true, start: 0 });
  assert.deepEqual([lpState({ lpSupply: L, mintSupply: 0, history: passed }).state, lpState({ lpSupply: L, mintSupply: 0, history: passed }).withdrawnShare], ['withdrawn', 0.95]);
  const tail = lpHistory([out(19_000_000, false, true, 2), out(1_000_000, true, false, 3)], { complete: false });
  assert.equal(lpState({ lpSupply: L, mintSupply: 0, history: tail }).state, 'unclear');
  // 4% burnt, then the creator withdraws the other 96%: withdrawn, under 5% of the liquidity left.
  const most = lpHistory([add(1_000_000, true), out(40_000, true, false, 1), out(960_000, true, true, 2)], { complete: true, start: 0 });
  assert.equal(lpState({ lpSupply: 40_100, mintSupply: 0, history: most }).state, 'withdrawn');
  // 6% burnt, then the other 94% withdrawn: 6% of the SOL stays locked, over the record's 5%. Burned, 94% withdrawn.
  const six = lpHistory([add(1_000_000, true), out(60_000, true, false, 1), out(940_000, true, true, 2)], { complete: true, start: 0 });
  const sixState = lpState({ lpSupply: 60_100, mintSupply: 0, history: six });
  assert.deepEqual([sixState.state, sixState.withdrawnShare], ['burned', 0.94]);
  // 60% burnt, then the rest withdrawn: burned.
  const less = lpHistory([add(1_000_000, true), out(600_000, true, false, 1), out(400_000, true, true, 2)], { complete: true, start: 0 });
  assert.equal(lpState({ lpSupply: 600_100, mintSupply: 0, history: less }).state, 'burned');
});

test('an earlier lp_supply read counts only with no LP in supply, and at the 95% bar: it does not know who withdrew', () => {
  // LP in supply: open, however much the earlier read shows withdrawn since. Someone else may have deposited
  // in between and taken it back out.
  assert.deepEqual(lpState({ lpSupply: 30_000_100, mintSupply: 30_000_000, earlierLpSupply: 1_000_000_100 }).state, 'open');
  assert.deepEqual(lpState({ lpSupply: 100_000_100, mintSupply: 100_000_000, earlierLpSupply: 1_000_000_100 }).state, 'open');
  // No LP in supply and 99.96% of it withdrawn since the earlier read: withdrawn, from the earlier read.
  assert.deepEqual([lpState({ lpSupply: 400_100, mintSupply: 0, earlierLpSupply: 1_000_000_100 }).state, lpState({ lpSupply: 400_100, mintSupply: 0, earlierLpSupply: 1_000_000_100 }).from], ['withdrawn', 'earlier']);
  // A pool whose maker burnt all S units of LP (a lock), visited by a wallet that deposited 2S, was read by the
  // new-pool log then, and withdrew its 2S: two thirds of the LP seen were withdrawn. Unclear, not withdrawn.
  const S = 1_000_000_000_000;
  assert.equal(lpState({ lpSupply: 100 + S, mintSupply: 0, earlierLpSupply: 100 + 3 * S }).state, 'unclear');
  // The earlier read is the same as now: nothing withdrawn since, so it cannot tell.
  assert.deepEqual(lpState({ lpSupply: 400_100, mintSupply: 0, earlierLpSupply: 400_100 }).state, 'unclear');
});

test('a withdraw is a PumpSwap withdraw instruction; an SPL burn is not, even with the SOL vault in the transaction', () => {
  const r = read('withdrawnAfterSliverBurn');
  const [crumb, main, burn] = txsOf('withdrawnAfterSliverBurn');
  assert.equal(classifyLiquidityTx(main, r).withdraw, true);
  assert.equal(classifyLiquidityTx(crumb, r).withdraw, true);
  assert.equal(classifyLiquidityTx(burn, r).withdraw, false);
  // The burn with the SOL vault listed, and SOL leaving it (a sell in the same transaction): still no withdraw.
  const mixed = structuredClone(burn);
  const keys = mixed.transaction.message.accountKeys;
  keys.push({ pubkey: r.solVault, signer: false, writable: true });
  const vault = (amount) => ({ accountIndex: keys.length - 1, mint: 'So11111111111111111111111111111111111111112', owner: r.pool, uiTokenAmount: { amount: String(amount), decimals: 9 } });
  mixed.meta.preTokenBalances.push(vault(5e9));
  mixed.meta.postTokenBalances.push(vault(4e9));
  const c = classifyLiquidityTx(mixed, r);
  assert.deepEqual([c.kind, c.solOut, c.withdraw, isWithdraw(c)], ['remove', 1, false, false]);
  // A reply with no instructions (a trimmed one, or a stored entry from before): the SOL vault decides.
  const bare = structuredClone(main);
  delete bare.transaction.message.instructions;
  const b = classifyLiquidityTx(bare, r);
  assert.equal('withdraw' in b, false);
  assert.equal(isWithdraw(b), true);
  assert.equal(isWithdraw({ kind: 'remove', solOut: null }), false);
  assert.equal(isWithdraw({ kind: 'remove', solOut: 3, withdraw: false }), false);
  assert.equal(isWithdraw({ kind: 'add', solOut: -3 }), false);
});

test('pullBeforeFlag on BKxP flagged after its pull: the main withdraw, not the burn or the crumb', () => {
  const { entries } = newest('withdrawnAfterSliverBurn', 4);
  const p = { flaggedAt: Date.parse('2026-12-11T07:00:00Z'), chain: {}, liq: entries };
  const pull = pullBeforeFlag(p);
  assert.deepEqual([pull.sig.slice(0, 6), pull.solOut, pull.shape, pull.seenAt, pull.followUps.map((f) => f.sig.slice(0, 6))], ['3TKNJb', 637.219494027, 'withdraw', null, ['61JHeb']]);
  // Flagged between the burn and the withdraw: LP in supply at the flag, no pull before it.
  assert.equal(pullBeforeFlag({ ...p, flaggedAt: Date.parse('2026-12-11T06:24:55Z') }), null);
});

test('lpDownPct adds back LP burnt after the flag: a burn is no LP down', () => {
  const F = 1_000_000;
  const p = (withdraw) => ({ flaggedAt: F, chain: { lpSupplyAtFlag: 1000, lpSupplyNow: 0 }, liq: [{ kind: 'remove', at: F + 1, lpDelta: -1000, withdraw }] });
  assert.equal(lpDownPct(p(false)), 0);
  assert.equal(lpDownPct(p(true)), 1);
  // A burn before the flag is in lpSupplyAtFlag already.
  assert.equal(lpDownPct({ flaggedAt: F, chain: { lpSupplyAtFlag: 1000, lpSupplyNow: 400 }, liq: [{ kind: 'remove', at: F - 1, lpDelta: -500, withdraw: false }] }), 0.6);
});

test('after the flag, a withdraw that leaves no LP is a pull only when it took 95% of the LP it and the burns held', () => {
  const F = Date.parse('2026-12-11T06:00:00Z');
  const rec = () => ({ pool: 'X', symbol: 'X', flaggedAt: F, status: 'trading', lpBurned: false, seenEmpty: false, chain: { peakSol: 200, lpSupplyNow: 1000 }, liq: [], pull: null });
  const burn = (lp) => ({ sig: 'BURN', at: F + 60_000, kind: 'remove', signers: ['c'], byCreator: true, lpDelta: -lp, lpShare: lp / 1000, solBefore: null, solAfter: null, solOut: null, sellInTx: null, withdraw: false });
  const rest = (lp, solAfter) => ({ sig: 'REST', at: F + 120_000, kind: 'remove', signers: ['c'], byCreator: true, lpDelta: -lp, lpShare: 1, solBefore: 200, solAfter, solOut: 200 - solAfter, sellInTx: false, withdraw: true });
  // 60% burnt, then the other 40% withdrawn: 120 SOL stays in the pool, locked. No pull.
  const a = rec();
  applyLiquidity(a, [burn(600), rest(400, 120)], F + 3 * 60_000);
  assert.deepEqual([a.status, a.pull], ['trading', null]);
  // 10% burnt, then the other 90% withdrawn: 20 SOL (10% of the peak) stays, locked. No pull, as for a
  // withdraw of 90% with the rest held.
  const b = rec();
  applyLiquidity(b, [burn(100), rest(900, 20)], F + 3 * 60_000);
  assert.deepEqual([b.status, b.pull], ['trading', null]);
  // 4% burnt, then the other 96% withdrawn: 8 SOL (4%) stays. A pull.
  const c = rec();
  applyLiquidity(c, [burn(40), rest(960, 8)], F + 3 * 60_000);
  assert.deepEqual([c.status, c.pull.sig], ['pulled', 'REST']);
  // The rule's other clause, a withdraw that took the rest of the LP: the peak since the flag is stale (100
  // SOL) and trading took the vault to 400 SOL after a first small withdraw. Then 3% of the LP left is burnt
  // and the other 97% withdrawn: 12 SOL stays, 12% of the stale peak but 3% of the SOL before. A pull; with
  // 10% burnt (40 SOL stays) it is not.
  const step = { sig: 'STEP', at: F + 30_000, kind: 'remove', signers: ['c'], byCreator: true, lpDelta: -10, lpShare: 0.01, solBefore: 100, solAfter: 99, solOut: 1, sellInTx: false, withdraw: true };
  const late = (burnt, solAfter) => {
    const q = { ...rec(), chain: { peakSol: 100, lpSupplyNow: 1000 } };
    const took = 990 - burnt;
    applyLiquidity(q, [step, { ...burn(burnt), at: F + 60_000 }, { ...rest(took, solAfter), solBefore: 400, solOut: 400 - solAfter }], F + 3 * 60_000);
    return [q.status, q.pull?.sig ?? null];
  };
  assert.deepEqual(late(29.7, 12), ['pulled', 'REST']);
  assert.deepEqual(late(99, 40), ['trading', null]);
});

test('pullBeforeFlag: no pull before the flag when the SOL stayed, whatever the order of withdraw and burn', () => {
  // Create 100 SOL, withdraw half (100 -> 50 SOL), then burn the other half: 50 SOL stays, locked. The
  // after-flag rule takes no pull from this history, and neither does the rule before the flag.
  const F = Date.parse('2026-12-11T06:00:00Z');
  const S = 1_000_000;
  const add = { sig: 'CREATE', at: F - 300_000, kind: 'add', signers: ['c'], byCreator: true, create: true, lpDelta: S, lpShare: null, solBefore: 0, solAfter: 100, solOut: -100 };
  const half = { sig: 'HALF', at: F - 240_000, kind: 'remove', signers: ['c'], byCreator: true, lpDelta: -S / 2, lpShare: 0.5, solBefore: 100, solAfter: 50, solOut: 50, sellInTx: false, withdraw: true };
  const burn = { sig: 'BURN', at: F - 180_000, kind: 'remove', signers: ['c'], byCreator: true, lpDelta: -S / 2, lpShare: 1, solBefore: null, solAfter: null, solOut: null, sellInTx: null, withdraw: false };
  const p = { flaggedAt: F, chain: {}, liq: [add, half, burn] };
  assert.equal(findPull(p.liq, {}), null);
  assert.equal(pullBeforeFlag(p), null);
  assert.equal(lpState({ lpSupply: 100 + S / 2, mintSupply: 0, history: lpHistory(p.liq, { complete: true, start: 0 }) }).state, 'burned');
  // Burn first, then withdraw the other half: the same.
  const burnFirst = { ...burn, at: F - 240_000, lpShare: 0.5 };
  const rest = { ...half, at: F - 180_000, lpShare: 1 };
  assert.equal(pullBeforeFlag({ ...p, liq: [add, burnFirst, rest] }), null);
  // All the LP burnt, then another wallet deposits 99 times as much and takes it back out: its withdraw
  // nets out against its deposit, so no pull either.
  const dep = { ...add, sig: 'DEP', at: F - 200_000, create: false, byCreator: false, signers: ['o'], lpDelta: 99 * S, solBefore: 100, solAfter: 10_000, solOut: -9900 };
  const back = { ...half, sig: 'BACK', at: F - 100_000, byCreator: false, signers: ['o'], lpDelta: -99 * S, lpShare: 1, solBefore: 10_000, solAfter: 100, solOut: 9900 };
  const visited = [add, { ...burn, at: F - 250_000, lpDelta: -S, lpShare: 1 }, dep, back];
  assert.equal(visited.reduce((n, e) => n + e.lpDelta, 0), 0); // no LP in supply at the flag
  assert.equal(pullBeforeFlag({ ...p, liq: visited }), null);
  // The same withdraw with no deposit before it (LP the maker passed on): a pull.
  const passed = [add, { ...back, lpDelta: -S, solBefore: 100, solAfter: 0.001, solOut: 99.999 }];
  assert.equal(pullBeforeFlag({ ...p, liq: passed })?.sig, 'BACK');
});
