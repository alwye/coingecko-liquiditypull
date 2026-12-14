// The LP-burn fix after review (12 Dec): what may be called withdrawn, burned or pulled when some LP was burnt.
// Transactions here are built (see tx()): the real ones are in fixtures/lp/cases.json (lpstate.test.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lpHistory, lpState } from '../src/lpstate.js';
import { applyLiquidity, classifyLiquidityTx, classifyNewest } from '../src/chain.js';
import { recordLpState } from '../src/creators.js';
import { Checker, statusOf, sentence } from '../src/check.js';
import { flagsPayload } from '../src/flags.js';
import { migrateLpBurned } from '../src/migrate.js';
import { counted, notCountedReason } from '../src/record.js';
import { Store } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import { b58encode, PUMP_AMM } from '../src/solana.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
// Addresses borrowed from fixtures/lp/cases.json; in these built transactions they only stand for roles.
const CREATOR = '9rce4Cjij9oWqmgKYW151LtuF7CKbZzZKdbZ9zLUoHbi';
const OTHER = 'bqkrRgBhbfHTqedaYbD7WvLVgVrvEjUi2QsBvpH9Tes';
const POOL = 'BKxPARUBGU64T3aVrfxzD3BzMLDxgrSVHucgGDz7YM3T';
const LP_MINT = '8JVSKrYJBSAZqXdZReQjRqavUKPyVDKu43nxrPQtoRFv';
const VAULT = 'HpUfSXsRxy2zDyJFYFmYNUbNGyc5KKdHMuGp8adn1WLc';
const ATA = 'ELxX6QmmHQQYJB5S6TFm6zXNs3YNgcZXJsi9qzmbowMi';
const IX = {
  create: [233, 146, 209, 142, 207, 104, 64, 188], // sha256('global:create_pool')[0..8], as in BKxP's and 8JVS's real create
  deposit: [242, 35, 198, 137, 82, 225, 242, 182],
  withdraw: [183, 18, 70, 156, 148, 109, 161, 34],
};
const T0 = Date.parse('2026-12-11T06:00:00Z');
const MIN = 60_000;
const S = 1_000_000_000_000;
const pool = { creator: CREATOR, lpMint: LP_MINT, solVault: VAULT };

// A built jsonParsed getTransaction reply. lp: [before, after] of the signer's LP account; sol: [before,
// after] of the SOL vault, or null when the vault is not in it (an SPL burn); ix: create, deposit, withdraw or burn.
function tx({ sig, at, signer = CREATOR, lp, sol = null, ix }) {
  const keys = [
    { pubkey: signer, signer: true, writable: true },
    { pubkey: ATA, signer: false, writable: true },
    { pubkey: LP_MINT, signer: false, writable: true },
    { pubkey: POOL, signer: false, writable: true },
    { pubkey: PUMP_AMM, signer: false, writable: false },
    { pubkey: TOKEN, signer: false, writable: false },
  ];
  if (sol) keys.push({ pubkey: VAULT, signer: false, writable: true });
  const bal = (i, mint, owner, amount) => ({ accountIndex: i, mint, owner, uiTokenAmount: { amount: String(amount), decimals: 9 } });
  const pre = [bal(1, LP_MINT, signer, lp[0])];
  const post = [bal(1, LP_MINT, signer, lp[1])];
  if (sol) {
    pre.push(bal(6, WSOL, POOL, Math.round(sol[0] * 1e9)));
    post.push(bal(6, WSOL, POOL, Math.round(sol[1] * 1e9)));
  }
  const pump = (d) => ({ programId: PUMP_AMM, accounts: [POOL, signer, LP_MINT, ATA, VAULT], data: b58encode(Buffer.from([...d, 0, 0, 0, 0, 0, 0, 0, 0])) });
  const instructions = ix === 'burn'
    ? [{ programId: TOKEN, program: 'spl-token', parsed: { type: 'burn', info: { account: ATA, mint: LP_MINT, authority: signer, amount: String(lp[0] - lp[1]) } } }]
    : [pump(IX[ix])];
  return {
    blockTime: Math.floor(at / 1000), slot: Math.floor(at / 400),
    transaction: { signatures: [sig], message: { accountKeys: keys, instructions } },
    meta: { err: null, preTokenBalances: pre, postTokenBalances: post, innerInstructions: [] },
  };
}

// One LP mint's history, served the way readWhole asks for it (newest first, paged with before).
function rpcFor(txs) {
  const newestFirst = [...txs].reverse();
  return async (method, params) => {
    if (method === 'getSignaturesForAddress') {
      const opts = params[1] || {};
      let list = newestFirst.map((t) => ({ signature: t.transaction.signatures[0], slot: t.slot, blockTime: t.blockTime, err: null }));
      if (opts.before) list = list.slice(list.findIndex((x) => x.signature === opts.before) + 1);
      return list.slice(0, opts.limit ?? 1000);
    }
    if (method === 'getTransaction') return structuredClone(txs.find((t) => t.transaction.signatures[0] === params[0]) ?? null);
    throw new Error(`unexpected ${method}`);
  };
}

const record = (over = {}) => ({
  pool: POOL, symbol: 'X', baseMint: LP_MINT, flaggedAt: T0 + 60 * MIN, reasons: ['test'], ruleVersion: 1,
  walletMade: true, lpBurned: false, coldStart: false, seenEmpty: false, status: 'trading', pull: null, liq: [], emptiedAt: null,
  chain: { creator: CREATOR, canonical: false, lpMint: LP_MINT, solVault: VAULT, lpSupplyAtFlag: 0, lpSupplyNow: 0, solNow: 50, solAt: T0 + 60 * MIN, peakSol: 50 },
  ...over,
});

async function settle(txs, { poolLp, solNow = 50 }) {
  const p = record({ chain: { ...record().chain, solNow, peakSol: solNow, lpUnsettled: { poolLp, tries: 0 } } });
  const fake = { rpc: rpcFor(txs), now: () => p.flaggedAt + MIN, warn: () => {} };
  const ok = await Tracker.prototype.settleBurnt.call(fake, p);
  return { ok, p };
}

test('settleBurnt (built): half withdrawn and half burnt before the flag is LP burned, in either order, never pulled', async () => {
  const create = tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 100], ix: 'create' });
  // Withdraw first, then burn: the withdraw left 50 SOL and LP in supply.
  const a = await settle([create, tx({ sig: 'half1', at: T0 + MIN, lp: [S, S / 2], sol: [100, 50], ix: 'withdraw' }), tx({ sig: 'burn1', at: T0 + 2 * MIN, lp: [S / 2, 0], ix: 'burn' })], { poolLp: 100 + S / 2 });
  // Burn first, then withdraw: the withdraw left no LP in supply, and 50 SOL.
  const b = await settle([create, tx({ sig: 'burn1', at: T0 + MIN, lp: [S, S / 2], ix: 'burn' }), tx({ sig: 'half1', at: T0 + 2 * MIN, lp: [S / 2, 0], sol: [100, 50], ix: 'withdraw' })], { poolLp: 100 + S / 2 });
  for (const { ok, p } of [a, b]) {
    assert.equal(ok, true);
    assert.deepEqual([p.status, p.seenEmpty, p.lpBurned, p.pull, p.chain.lpUnsettled], ['trading', false, true, null, undefined]);
    assert.equal(counted(p), false);
  }
});

test('settleBurnt (built): 96% of the LP withdrawn, but no withdraw took the SOL: LP burned, not pulled', async () => {
  // 90% withdrawn (100 -> 10 SOL), buys take the vault back to 100 SOL, 4% burnt, the last 6% withdrawn
  // (100 -> 40 SOL). 40 SOL stays in the pool, locked: no withdraw meets the record's pull rule.
  const txs = [
    tx({ sig: 'create1', at: T0, lp: [0, 100 * S], sol: [0, 100], ix: 'create' }),
    tx({ sig: 'w90', at: T0 + MIN, lp: [100 * S, 10 * S], sol: [100, 10], ix: 'withdraw' }),
    tx({ sig: 'burn4', at: T0 + 3 * MIN, lp: [10 * S, 6 * S], ix: 'burn' }),
    tx({ sig: 'w6', at: T0 + 4 * MIN, lp: [6 * S, 0], sol: [100, 40], ix: 'withdraw' }),
  ];
  const { entries, start } = classifyNewest([...txs].reverse(), pool, 0);
  assert.equal(lpState({ lpSupply: 100 + 4 * S, mintSupply: 0, history: lpHistory(entries, { complete: true, start }) }).state, 'withdrawn');
  const { ok, p } = await settle(txs, { poolLp: 100 + 4 * S, solNow: 40 });
  assert.deepEqual([ok, p.status, p.seenEmpty, p.lpBurned, p.pull], [true, 'trading', false, true, null]);
});

test('settleBurnt (built): a record the old rule marked LP burned has no lp_supply kept; its history gives it', async () => {
  const txs = [
    tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 600], ix: 'create' }),
    tx({ sig: 'burn1', at: T0 + 20_000, lp: [S, S - 30_000], ix: 'burn' }),
    tx({ sig: 'pull1', at: T0 + 40_000, lp: [S - 30_000, 0], sol: [600, 0.00002], ix: 'withdraw' }),
  ];
  const { ok, p } = await settle(txs, { poolLp: null, solNow: 0.00002 });
  assert.deepEqual([ok, p.status, p.seenEmpty, p.lpBurned, p.pull.sig, p.pull.solOut], [true, 'pulled', true, false, 'pull1', 599.99998]);
});

test('lpHistory: from the creation only with every block time known and the creation, a create_pool, oldest (built)', () => {
  const create = tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 10], ix: 'create' });
  const deposit = tx({ sig: 'dep1', at: T0 + 2 * MIN, lp: [0, S], sol: [10, 20], ix: 'deposit' });
  const out = tx({ sig: 'out1', at: T0 + 3 * MIN, lp: [S, 0], sol: [20, 10], ix: 'withdraw' });
  const burn = tx({ sig: 'burn1', at: T0 + MIN, lp: [S, 0], ix: 'burn' });
  const h = (list) => {
    const { entries, start } = classifyNewest([...list].reverse(), pool, 0);
    return lpHistory(entries, { complete: true, start });
  };
  assert.equal(h([create, burn, deposit, out]).fromCreation, true);
  // An RPC that dropped the first two: the oldest left is a deposit signed by the creator, not a create_pool.
  assert.equal(h([deposit, out]).fromCreation, false);
  // An entry without a block time cannot be put in order: not from the creation.
  assert.equal(lpHistory([{ kind: 'add', lpDelta: 5, byCreator: true, at: null }, { kind: 'remove', lpDelta: -5, at: 10, withdraw: true }], { complete: true, start: 0 }).fromCreation, false);
  // Stored entries without instructions (before this fix): the oldest add the creator signed stands for it.
  assert.equal(lpHistory([{ kind: 'add', lpDelta: 5, byCreator: true, at: 1 }], { complete: true, start: 0 }).fromCreation, true);
  assert.equal(lpHistory([{ kind: 'add', lpDelta: 5, byCreator: false, at: 1 }], { complete: true, start: 0 }).fromCreation, false);
});

test('lpState: a history from the creation that matches the LP mint read sets aside an older lp_supply read (built)', () => {
  // The pool account read before a sliver pull (lp_supply 100 + S), the LP mint read after it (0), the
  // history last: create S, burn 30,000, withdraw the rest. Withdrawn, not burned.
  const txs = [
    tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 600], ix: 'create' }),
    tx({ sig: 'burn1', at: T0 + 20_000, lp: [S, S - 30_000], ix: 'burn' }),
    tx({ sig: 'pull1', at: T0 + 40_000, lp: [S - 30_000, 0], sol: [600, 0.00002], ix: 'withdraw' }),
  ];
  const { entries, start } = classifyNewest([...txs].reverse(), pool, 0);
  const h = lpHistory(entries, { complete: true, start });
  const stale = lpState({ lpSupply: 100 + S, mintSupply: 0, history: h });
  assert.deepEqual([stale.state, stale.whole, stale.burnt], ['withdrawn', true, 30_000]);
  assert.equal(lpState({ lpSupply: 100 + 30_000, mintSupply: 0, history: h }).state, 'withdrawn');
  // The same from a pull with no burn, read the same way: withdrawn (no share of exactly a half any more).
  const plain = classifyNewest([tx({ sig: 'pull2', at: T0 + 40_000, lp: [S, 0], sol: [600, 0.00002], ix: 'withdraw' }), txs[0]], pool, 0);
  assert.equal(lpState({ lpSupply: 100 + S, mintSupply: 0, history: lpHistory(plain.entries, { complete: true, start: plain.start }) }).state, 'withdrawn');
  // A history that does not add up to the mint read (a deposit landed after the mint read): it decides
  // nothing, and with the creator's withdraws under 95% of the LP the answer is unclear, not burned.
  const late = classifyNewest([tx({ sig: 'dep9', at: T0 + 60_000, signer: OTHER, lp: [0, 5_000], sol: [0.00002, 1], ix: 'deposit' }), ...[...txs].reverse()], pool, 0);
  const off = lpState({ lpSupply: 100 + S, mintSupply: 0, history: lpHistory(late.entries, { complete: true, start: late.start }) });
  assert.deepEqual([off.state, off.whole], ['unclear', false]);
});

test('statusOf: a burn read with no SOL read keeps the record\'s emptied; a record pull is contradicted by it', () => {
  const W = { walletMade: true, canonical: false, lpSupply: 0, sol: null, withdrawn: false };
  assert.equal(statusOf({ ...W, recorded: 'emptied' }), 'emptied');
  assert.equal(statusOf({ ...W, recorded: 'pulled' }), 'lp_burned');
  assert.equal(statusOf({ ...W, recorded: null }), 'lp_burned');
  assert.equal(statusOf({ ...W, sol: 0.1, recorded: 'emptied' }), 'emptied');
  assert.equal(statusOf({ ...W, sol: 40, recorded: 'emptied' }), 'lp_burned'); // a read that contradicts it wins
});

test('statusOf: a wallet pool whose LP is burnt is emptied only when it once held more than the empty bar', () => {
  const W = { walletMade: true, canonical: false, lpSupply: 0, sol: 0.1, withdrawn: false };
  // Made with 0.1 SOL and never filled (8JVS), or nothing read of what it held: LP burned, not emptied.
  assert.equal(statusOf(W), 'lp_burned');
  assert.equal(statusOf({ ...W, heldSol: 0.1 }), 'lp_burned');
  assert.equal(statusOf({ ...W, heldSol: 0.5 }), 'lp_burned'); // not more than the bar
  // It held more: its peak since the flag, or the vault in its LP transactions read.
  assert.equal(statusOf({ ...W, peakSol: 50 }), 'emptied');
  assert.equal(statusOf({ ...W, heldSol: 5 }), 'emptied');
  assert.equal(statusOf({ ...W, heldSol: 5, sol: 0.6 }), 'lp_burned'); // 0.6 SOL is not empty
  // pump.fun pools are unchanged: under 0.5 SOL is emptied with no peak.
  assert.equal(statusOf({ walletMade: false, canonical: true, lpSupply: 0, sol: 0.1 }), 'emptied');
});

test('the check: the burnt share is exact from a history from creation, other wallets\' withdraws counted net, and at most from a partial one (built)', () => {
  // Create S; the creator burns 2%; LP the creator passed on (48%) is withdrawn by another wallet; the
  // creator withdraws the last 50%. Of the LP the creator made, 2% is burnt: not the 4% that its own
  // withdraws alone (50% against 2%) would give.
  const txs = [
    tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 100], ix: 'create' }),
    tx({ sig: 'burn2', at: T0 + MIN, lp: [S, 0.98 * S], ix: 'burn' }),
    tx({ sig: 'other48', at: T0 + 2 * MIN, signer: OTHER, lp: [0.48 * S, 0], sol: [100, 51], ix: 'withdraw' }),
    tx({ sig: 'last50', at: T0 + 3 * MIN, lp: [0.5 * S, 0], sol: [51, 0.001], ix: 'withdraw' }),
  ];
  const state = (list, complete) => {
    const { entries, start } = classifyNewest([...list].reverse(), pool, 0);
    return lpState({ lpSupply: 100 + 0.02 * S, mintSupply: 0, history: lpHistory(entries, { complete, start }) });
  };
  const s = { now: T0 + 4 * MIN, record: null, sol: 0.001, pull: null };
  const whole = state(txs, true);
  assert.deepEqual([whole.state, whole.whole, whole.withdrawnShare], ['withdrawn', true, 0.98]);
  assert.equal(sentence('pulled', { ...s, lp: whole }), 'The liquidity was withdrawn: no LP tokens are left and the pool holds under 0.01 SOL. 2% of the LP tokens were burned and the rest withdrawn.');
  // The newest 3 only: the creation is not among them, so only the creator\'s withdraws count and the share is a bound.
  const part = state(txs.slice(1), false);
  assert.deepEqual([part.state, part.whole], ['withdrawn', false]);
  assert.equal(sentence('pulled', { ...s, lp: part }), 'The liquidity was withdrawn: no LP tokens are left and the pool holds under 0.01 SOL. At most 4% of the LP tokens were burned and the rest withdrawn.');
});

test('at the flag without an LP mint read, a wallet pool above the 100 locked units has no LP supply at the flag yet (lp_supply - 100 counts LP burnt)', () => {
  const info = { creator: CREATOR, canonical: false, lpMint: LP_MINT, baseMint: 'x', coinCreator: null, lpSupply: 100 + S };
  const fields = (over, ch = {}) => Tracker.prototype.chainFields.call({}, { info: { ...info, ...over }, vault: VAULT, read: null, lastSig: null, lpSupplyNow: null, ...ch }, T0);
  // Made S, burnt 0.6 S, 0.4 S in supply: lp_supply - 100 would read as S in supply at the flag, and the LP down
  // figure as 60% withdrawn when nothing was.
  assert.equal(fields({}).lpSupplyAtFlag, null);
  assert.equal(fields({ lpSupply: 100 }).lpSupplyAtFlag, 0);
  assert.equal(fields({ canonical: true }).lpSupplyAtFlag, 0);
  assert.equal(fields({}, { read: { lpSupply: 0, sol: 40 } }).lpSupplyAtFlag, 0); // the LP mint read decides when there is one
  // Null until the history from creation is read, which fills it in (src/chain.js applyLiquidity).
  const p = record({ chain: { ...record().chain, lpSupplyAtFlag: null, lpSupplyNow: null } });
  const entries = classifyNewest([tx({ sig: 'burn60', at: T0 + MIN, lp: [S, 0.4 * S], ix: 'burn' }), tx({ sig: 'create1', at: T0, lp: [0, S], sol: [0, 100], ix: 'create' })], pool, 0.4 * S).entries;
  applyLiquidity(p, entries, p.flaggedAt + MIN, { fromStart: true, done: true, lpSupply: 0.4 * S });
  assert.equal(p.chain.lpSupplyAtFlag, 0.4 * S);
  assert.equal(flagsPayload([p], { now: p.flaggedAt + MIN }).flags[0].lpDownPct, 0);
});

const storeOf = (pools) => ({ get: (a) => pools.find((p) => p.pool === a) ?? null, all: () => pools });
const replayCheck = async (p) => {
  const c = new Checker({ rpc: async () => { throw new Error('no rpc in replay'); }, cg: {}, store: storeOf([p]), mode: 'replay', now: () => p.flaggedAt + 60 * MIN, creatorHistory: async () => null });
  return c.check(p.pool, '192.0.2.1');
};

test('check page: why a record pool is not counted, in words that fit a wallet pool and a pool not read yet', async () => {
  const note = (r) => r.facts.map((f) => f.text).find((t) => t.startsWith('Listed in the record, not counted'));
  // A wallet pool whose history showed the burn.
  const burnt = await replayCheck(record({ lpBurned: true, chain: { ...record().chain, historyFrom: 'creation' } }));
  assert.equal(note(burnt), 'Listed in the record, not counted: a pool whose LP tokens are burned.');
  assert.ok(!note(burnt).includes('pump.fun'));
  // A pump.fun pool keeps its words.
  const pump = await replayCheck(record({ walletMade: false, lpBurned: true, chain: { ...record().chain, canonical: true } }));
  assert.equal(note(pump), 'Listed in the record, not counted: a pump.fun pool with burned LP tokens.');
  // A pool whose LP history is not read yet is not called burned anywhere on the page.
  const unread = await replayCheck(record({ chain: { ...record().chain, lpUnsettled: { poolLp: 319_293, tries: 3 } } }));
  assert.equal(note(unread), 'Listed in the record, not counted: no LP tokens were in supply when it was spotted and some were burned; its LP history is not read yet.');
  // One the tracker no longer reads (src/tracker.js settleGiveUp) does not say "yet".
  const given = await replayCheck(record({ chain: { ...record().chain, lpUnsettled: { poolLp: 319_293, tries: 15, gaveUpAt: T0 } } }));
  assert.equal(note(given), 'Listed in the record, not counted: no LP tokens were in supply when it was spotted and some were burned; its LP history could not be read.');
  assert.equal(unread.status, 'no_lp');
  assert.ok(![unread.sentence, ...unread.facts.map((f) => f.text)].some((t) => /LP tokens are burned|LP burned/.test(t)), unread.sentence);
  // In replay nothing is read, and the sentence says so instead of "could not be read just now".
  assert.equal(unread.sentence, 'No LP tokens are in supply. A replay reads nothing on Solana, so a withdrawal cannot be told from a burn of the LP tokens.');
  assert.equal(sentence('no_lp', { lp: null }), 'No LP tokens are in supply. The pool account could not be read just now, so a withdrawal cannot be told from a burn of the LP tokens.');
});

test('skip list: no lp_burned reason for a pool whose LP history is not read, even one saved with lpBurned set', () => {
  const unread = record({ chain: { ...record().chain, lpUnsettled: { poolLp: 319_293, tries: 3 } } });
  const both = { ...unread, lpBurned: true }; // as the build before this review saved it
  const reasons = flagsPayload([unread, { ...both, pool: 'ELxX6QmmHQQYJB5S6TFm6zXNs3YNgcZXJsi9qzmbowMi' }], { now: unread.flaggedAt + MIN, statusAll: true }).flags.map((f) => f.reasons);
  assert.deepEqual(reasons, [['flagged'], ['flagged']]);
  // A settled burn keeps it.
  assert.deepEqual(flagsPayload([record({ lpBurned: true })], { now: T0 + 61 * MIN }).flags[0].reasons, ['flagged', 'lp_burned']);
});

test('vault fallback: a pool whose LP history is not read is emptied by selling, never pulled, when its vault runs dry', async () => {
  const p = record({ chain: { ...record().chain, peakSol: 50, lpUnsettled: { poolLp: 319_293, tries: 12 } }, last: { quotePriceUsd: 130 } });
  const saved = [];
  const fake = {
    now: () => p.flaggedAt + 30 * MIN, store: { all: () => [p], touch() {} }, fails: new Map([[p.pool, 3]]), reads: new Map(),
    rpc: async () => ({ value: [{ data: { parsed: { info: { mint: WSOL, tokenAmount: { amount: '1000000', decimals: 9 } } } } }] }),
    saveNow: (q) => saved.push(q.status), appendEvents() {}, log: { info() {} },
  };
  assert.equal(await Tracker.prototype.fallback.call(fake), 1);
  assert.deepEqual([p.status, p.pull, saved], ['emptied', null, ['emptied']]);
});

test('migrateLpBurned: a wallet record the old rule marked LP burned goes back to unsettled unless its history shows the burn', () => {
  const old = record({ lpBurned: true });
  const m = migrateLpBurned(old, { now: 5 });
  assert.deepEqual([m.lpBurned, m.chain.lpUnsettled, m.changedAt, counted(m), notCountedReason(m)], [false, { poolLp: null, tries: 0 }, 5, false, 'lpUnread']);
  assert.equal(old.lpBurned, true); // pure
  // Its stored history from the creation shows a full burn: kept.
  const liq = [
    { sig: 'c', at: T0, kind: 'add', byCreator: true, create: true, lpDelta: S, solBefore: 0, solAfter: 10, solOut: -10 },
    { sig: 'b', at: T0 + MIN, kind: 'remove', byCreator: true, withdraw: false, lpDelta: -S, solBefore: null, solAfter: null, solOut: null },
  ];
  const shown = record({ lpBurned: true, liq, chain: { ...record().chain, historyFrom: 'creation' } });
  assert.equal(migrateLpBurned(shown), shown);
  // A history from the creation that shows a pull is not a burn: unsettled, and settleBurnt reads it again.
  const pulled = { ...shown, liq: [liq[0], { ...liq[1], withdraw: true, solBefore: 10, solAfter: 0, solOut: 10 }] };
  assert.equal(migrateLpBurned(pulled).chain.lpUnsettled.poolLp, null);
  // pump.fun pools, and pools not LP burned, are left alone; one saved with both flags is unsettled only.
  const pump = record({ walletMade: false, lpBurned: true, chain: { ...record().chain, canonical: true } });
  assert.equal(migrateLpBurned(pump), pump);
  const plain = record();
  assert.equal(migrateLpBurned(plain), plain);
  const both = record({ lpBurned: true, chain: { ...record().chain, lpUnsettled: { poolLp: 319_293, tries: 2 } } });
  assert.deepEqual([migrateLpBurned(both).lpBurned, migrateLpBurned(both).chain.lpUnsettled.tries], [false, 2]);
});

test('Store: a migrated LP-burned record is saved by the next flush', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-lpburn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'pools'));
  fs.writeFileSync(path.join(dir, 'pools', `${POOL}.json`), JSON.stringify(record({ lpBurned: true })));
  const quiet = { info() {}, warn() {}, error() {} };
  const store = new Store(dir, { log: quiet, now: () => 7 });
  assert.deepEqual([store.get(POOL).lpBurned, store.get(POOL).chain.lpUnsettled], [false, { poolLp: null, tries: 0 }]);
  store.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'pools', `${POOL}.json`), 'utf8'));
  assert.deepEqual([saved.lpBurned, saved.chain.lpUnsettled, saved.changedAt], [false, { poolLp: null, tries: 0 }, 7]);
});

test('recordLpState: the record vouches for a burn only once the LP history from creation was read', () => {
  assert.equal(recordLpState(record({ status: 'pulled' })), 'withdrawn');
  assert.equal(recordLpState(record({ lpBurned: true, chain: { ...record().chain, historyFrom: 'creation' } })), 'burned');
  // Marked by the rule before lpstate.js, or saved while unsettled: not known.
  assert.equal(recordLpState(record({ lpBurned: true })), null);
  assert.equal(recordLpState(record({ lpBurned: true, chain: { ...record().chain, historyFrom: 'creation', lpUnsettled: { poolLp: null, tries: 0 } } })), null);
  assert.equal(recordLpState(record({ walletMade: false, lpBurned: true })), null);
  assert.equal(recordLpState(null), null);
});

test('watch: no pull after the flag for a pool whose LP history is not read (built: a deposit, then a withdraw that empties the vault)', () => {
  // No LP in supply at the flag. Someone deposits after it and withdraws everything; until the history says
  // what the LP before did, that is no pull of the creator's pool.
  const p = record({ chain: { ...record().chain, lpUnsettled: { poolLp: 319_293, tries: 1 } } });
  const dep = classifyLiquidityTx(tx({ sig: 'dep1', at: p.flaggedAt + MIN, signer: OTHER, lp: [0, S], sol: [50, 100], ix: 'deposit' }), pool, 0);
  const out = classifyLiquidityTx(tx({ sig: 'out1', at: p.flaggedAt + 2 * MIN, signer: OTHER, lp: [S, 0], sol: [100, 0.001], ix: 'withdraw' }), pool, S);
  applyLiquidity(p, [dep, out], p.flaggedAt + 3 * MIN);
  assert.deepEqual([p.status, p.pull], ['trading', null]);
  // The same transactions on a settled pool: a pull.
  const q = record();
  applyLiquidity(q, [dep, out], q.flaggedAt + 3 * MIN);
  assert.deepEqual([q.status, q.pull?.sig], ['pulled', 'out1']);
});
