import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  watchKeys, decodeWatch, normalizeTx, classifyLiquidityTx, needsRead, applyLiquidity, emptiedCheck, lpDownPct,
  liquiditySignatures, getTx, readLiquidity, findPull, pullBeforeFlag, historyFromCreation,
} from '../src/chain.js';

// Real replies from the public Solana RPC, trimmed. Each file says where it came from in _source.
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/chain/${name}.json`, import.meta.url), 'utf8'));
const ALM = fixture('alm');
const QA = fixture('quantum-ai');
const QA_JSON = fixture('quantum-ai-json-encoding').txs[0];
const XM = fixture('x-money');
const QRL = fixture('qrl');
const QXM = fixture('qxm');
const WATCH = fixture('watch');

const S_ = 1000;
const MIN = 60_000;
const WSOL = 'So11111111111111111111111111111111111111112';
const sigOf = (f, prefix) => f.signatures.find((s) => s.signature.startsWith(prefix)).signature;
const txOf = (f, prefix) => f.txs.find((t) => t.transaction.signatures[0].startsWith(prefix));
const classify = (f, prefix) => classifyLiquidityTx(txOf(f, prefix), f.pool, f.lpSupplyBefore[sigOf(f, prefix)]);

// A v2 record as adopt() leaves it, from a fixture's pool fields.
function record(f, chain = {}, over = {}) {
  const { pool, symbol, creator, lpMint, solVault, flaggedAt, solAtFlag } = f.pool;
  return {
    pool, symbol, flaggedAt, status: 'trading', lpBurned: false, coldStart: false, seenEmpty: false,
    chain: { creator, lpMint, solVault, lpSupplyAtFlag: null, lpSupplyNow: null, peakSol: solAtFlag ?? null, lastSig: null, ...chain },
    liq: [], pull: null, emptiedAt: null, stoppedAt: null,
    ...over,
  };
}

// A fake RPC serving an LP mint's history as it stood at clock.now.
function fakeRpc(history, clock = { now: Infinity }) {
  const calls = [];
  const rpc = async (method, params, opts) => {
    calls.push({ method, params, lane: opts?.lane });
    const seen = history.signatures.filter((s) => s.blockTime * S_ <= clock.now);
    if (method === 'getSignaturesForAddress') {
      const { before, until, limit } = params[1];
      let list = before ? seen.slice(seen.findIndex((s) => s.signature === before) + 1) : seen;
      const stop = until ? list.findIndex((s) => s.signature === until) : -1;
      if (stop >= 0) list = list.slice(0, stop);
      return list.slice(0, limit);
    }
    if (method === 'getTransaction') {
      if (!seen.some((s) => s.signature === params[0])) return null;
      return history.txs.find((t) => t.transaction.signatures[0] === params[0]) ?? null;
    }
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, calls };
}

// Plays the tracker: the watch keeps the peak, a read that calls for it pulls in the LP mint's new
// transactions, and two low reads with no LP change mark the pool emptied.
async function watch(p, history, reads) {
  const clock = { now: 0 };
  const { rpc, calls } = fakeRpc(history, clock);
  const events = [];
  let prev = null;
  for (const [t, lpSupply, sol] of reads) {
    clock.now = t;
    const read = { lpSupply, sol };
    p.chain.peakSol = Math.max(p.chain.peakSol ?? 0, sol);
    if (needsRead(p, read)) {
      const r = await readLiquidity(rpc, p);
      events.push(...applyLiquidity(p, r.entries, t, r).events);
    }
    if (emptiedCheck(p, read, prev)) {
      p.status = 'emptied';
      events.push({ type: 'emptied', t });
    }
    prev = read;
  }
  return { events, calls };
}

test('watch keys and decoding of a real reply: WSOL-base, WSOL-quote (pump.fun) and withdrawn pools', () => {
  const [acr, qxm, motes] = WATCH.pools;
  assert.equal(acr.wsol, 'base');
  assert.equal(qxm.wsol, 'quote');
  const pools = [acr, { pool: 'NO_CHAIN', chain: null }, qxm, motes];
  assert.deepEqual(watchKeys(pools), [acr, qxm, motes].flatMap((p) => [p.chain.lpMint, p.chain.solVault]));
  const reads = decodeWatch(WATCH.value, pools);
  assert.equal(reads.size, 3);
  assert.deepEqual(reads.get(acr.pool), { lpSupply: 71371422852467, sol: 712.407250712 });
  assert.deepEqual(reads.get(qxm.pool), { lpSupply: 0, sol: 323.443073996 }); // LP burned, still trading
  assert.deepEqual(reads.get(motes.pool), { lpSupply: 0, sol: 1e-9 }); // withdrawn
});

test('decodeWatch: a closed account reads as 0, an unreadable entry leaves its pool out', () => {
  const [acr, qxm, motes] = WATCH.pools;
  const value = [...WATCH.value];
  value[1] = null; // ACR's vault closed
  value[2] = { data: ['AAAA', 'base64'], owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' }; // QXM's mint not parsed
  value[4] = null; // MOTES's LP mint closed
  const reads = decodeWatch(value, WATCH.pools);
  assert.deepEqual([...reads.keys()], [acr.pool, motes.pool]);
  assert.deepEqual(reads.get(acr.pool), { lpSupply: 71371422852467, sol: 0 });
  assert.deepEqual(reads.get(motes.pool), { lpSupply: 0, sol: 1e-9 });
  assert.equal(reads.has(qxm.pool), false);
  assert.equal(decodeWatch(WATCH.value.slice(0, 4), WATCH.pools).size, 2);
  assert.equal(decodeWatch([WATCH.value[0], WATCH.value[0]], [acr]).size, 0); // a mint where the vault should be
  const tokenSide = structuredClone(WATCH.value[1]);
  tokenSide.data.parsed.info.mint = 'AAx74LqAkprpuHeKFr7pRLXHdxuzK7hA8qFNrDWNTY8'; // ACR's other mint
  assert.equal(decodeWatch([WATCH.value[0], tokenSide], WATCH.pools.slice(0, 1)).size, 0);
});

test('ALM 2wbky8ha: the creator withdrew all the LP and 999.98 SOL', () => {
  const c = classify(ALM, '2wbky8ha');
  assert.equal(c.kind, 'remove');
  assert.equal(c.lpShare.toFixed(3), '1.000');
  assert.equal(c.solOut.toFixed(2), '999.98');
  assert.equal(c.byCreator, true);
  assert.equal(c.sellInTx, false);
  assert.deepEqual(c.signers, [ALM.pool.creator]);
  assert.equal(c.at, Date.parse('2026-12-06T05:26:39Z'));
});

test('Quantum AI 4nypN5gP: 90% of the LP withdrawn, then a sell in the same transaction', () => {
  const c = classify(QA, '4nypN5gP');
  assert.equal(c.kind, 'remove');
  assert.ok(Math.abs(c.lpShare - 0.9) <= 0.001);
  assert.equal(c.solBefore.toFixed(2), '235.86');
  assert.equal(c.solAfter.toFixed(2), '2.59');
  assert.equal(c.sellInTx, true);
  assert.equal(c.byCreator, true);
});

test('X Money 34F9x6Gd: an add by the creator', () => {
  const c = classify(XM, '34F9x6Gd');
  assert.equal(c.kind, 'add');
  assert.equal(c.byCreator, true);
  assert.equal(c.lpDelta, 194626434);
  assert.ok(c.solOut < 0); // SOL went into the vault
  assert.equal(c.sellInTx, false);
});

test('QRL PAvZ1XD3: the creator signed, another wallet paid the fee', () => {
  const c = classify(QRL, 'PAvZ1XD3');
  assert.equal(c.kind, 'remove');
  assert.equal(c.byCreator, true);
  assert.notEqual(c.feePayer, QRL.pool.creator);
  assert.deepEqual(c.signers, [c.feePayer, QRL.pool.creator]);
});

test('json and jsonParsed replies of one transaction read the same', () => {
  const parsed = txOf(QA, '4nypN5gP');
  assert.equal(typeof QA_JSON.transaction.message.accountKeys[0], 'string');
  assert.ok(QA_JSON.meta.loadedAddresses.readonly.length > 0);
  assert.deepEqual(normalizeTx(QA_JSON), normalizeTx(parsed));
  const supply = QA.lpSupplyBefore[sigOf(QA, '4nypN5gP')];
  assert.deepEqual(classifyLiquidityTx(QA_JSON, QA.pool, supply), classifyLiquidityTx(parsed, QA.pool, supply));
});

test('failed transactions, unknown supply and no LP change', () => {
  assert.equal(classifyLiquidityTx(txOf(XM, '36tiR2VC'), XM.pool, 0), null);
  assert.equal(classifyLiquidityTx(null, XM.pool, 0), null);
  const c = classifyLiquidityTx(txOf(QA, '4nypN5gP'), QA.pool, null);
  assert.equal(c.lpShare, null);
  assert.equal(c.sellInTx, null);
  // pump.fun's migration mints the LP and burns it in the same (version-1) transaction.
  const m = classify(QXM, '57MsjXpR');
  assert.equal(m.kind, 'other');
  assert.equal(m.lpDelta, 0);
  assert.equal(m.byCreator, false);
});

test('readLiquidity rebuilds the LP supply from the pool creation, skips failed transactions and counts those that move no LP', async () => {
  for (const f of [ALM, QA, XM, QRL, QXM]) {
    const { rpc, calls } = fakeRpc(f);
    // No lastSig: the supply carried in lpSupplyNow cannot be placed in the history, so it starts at 0.
    const r = await readLiquidity(rpc, record(f, { lpSupplyNow: 5e12 }));
    assert.equal(r.lpSupply, f.lpSupplyNow, f.pool.symbol);
    assert.equal(r.lastSig, f.signatures[0].signature);
    assert.deepEqual([r.fromStart, r.done, r.error], [true, true, null]);
    const ok = f.signatures.filter((s) => !s.err);
    // QXM's two transactions (pump.fun's migration mints the LP and burns it at once) move no LP: counted only.
    const moved = f === QXM ? [] : ok.map((s) => s.signature).reverse();
    assert.deepEqual(r.entries.map((e) => e.sig), moved);
    assert.equal(r.other, ok.length - moved.length);
    assert.equal(calls.filter((x) => x.method === 'getTransaction').length, ok.length);
    for (const e of r.entries) {
      const before = f.lpSupplyBefore[e.sig];
      assert.equal(e.lpShare, before > 0 ? Math.abs(e.lpDelta) / before : null);
    }
  }
});

test('readLiquidity stops before a transaction the RPC cannot return yet', async () => {
  const pull = sigOf(QA, '4nypN5gP');
  const { rpc } = fakeRpc({ ...QA, txs: QA.txs.filter((t) => t.transaction.signatures[0] !== pull) });
  const r = await readLiquidity(rpc, record(QA));
  assert.deepEqual(r.entries.map((e) => e.sig), [sigOf(QA, 'eCoRKSC5')]);
  assert.equal(r.lastSig, sigOf(QA, 'eCoRKSC5'));
  assert.equal(r.lpSupply, QA.lpSupplyBefore[pull]);
});

test('backfill: X Money was pulled at 06:34; removes before the flag make no pull; a second run changes nothing', async () => {
  const { rpc } = fakeRpc(XM);
  const v1 = { at: Date.parse('2026-12-06T06:34:22Z'), seenAt: null, sig: null, signers: null, byCreator: null, source: 'v1' };
  const p = record(XM, {}, { status: 'pulled', pull: v1 });
  const r = await readLiquidity(rpc, p);
  const { events } = applyLiquidity(p, r.entries, Date.parse('2026-12-06T13:00:00Z'), { ...r, backfill: true });
  assert.equal(p.liq.length, 6);
  assert.equal(p.liq.filter((e) => e.kind === 'remove' && e.at < p.flaggedAt).length, 2);
  assert.equal(p.pull.sig, sigOf(XM, 'EbwCCefv'));
  assert.equal(p.pull.at, Date.parse('2026-12-06T06:34:22Z'));
  assert.equal(p.pull.shape, 'withdraw'); // the 50% remove at 02:29 came before the flag
  assert.equal(p.pull.byCreator, true);
  assert.equal(p.pull.seenAt, null);
  assert.equal(p.pull.source, 'chain');
  assert.equal(p.status, 'pulled');
  assert.equal(p.chain.lpSupplyNow, 0);
  assert.equal(p.chain.lastSig, XM.signatures[0].signature);
  assert.deepEqual(events.map((e) => e.type), ['pull']);

  const before = JSON.stringify(p);
  const again = await readLiquidity(rpc, p);
  assert.deepEqual(again.entries, []);
  assert.deepEqual(applyLiquidity(p, again.entries, Date.now(), { ...again, backfill: true }).events, []);
  assert.deepEqual(applyLiquidity(p, r.entries, Date.now(), { ...r, backfill: true }).events, []);
  assert.equal(JSON.stringify(p), before);
});

test('Quantum AI from the watch: a withdraw + sell pull at its block time, then a follow-up', async () => {
  const create = sigOf(QA, 'eCoRKSC5');
  const atFlag = QA.lpSupplyBefore[sigOf(QA, '4nypN5gP')];
  const p = record(QA, { lpSupplyAtFlag: atFlag, lpSupplyNow: atFlag, lastSig: create });
  // Reads as the watch would see them after each transaction (vault balances from the transactions).
  const { events } = await watch(p, QA, [
    [Date.parse('2026-12-06T08:30:44Z'), 1288409872663, 2.590876842],
    [Date.parse('2026-12-06T08:32:49Z'), 0, 2e-9],
  ]);
  assert.deepEqual(events.map((e) => e.type), ['pull', 'follow_up']);
  assert.equal(p.pull.at, Date.parse('2026-12-06T08:30:34Z'));
  assert.equal(p.pull.seenAt - p.pull.at, 10 * S_);
  assert.equal(p.pull.shape, 'withdraw + sell');
  assert.equal(p.pull.followUps.length, 1);
  assert.equal(p.pull.followUps[0].at - p.pull.at, 125 * S_);
  assert.equal(p.pull.followUps[0].solOut.toFixed(2), '14.78');
  assert.equal(lpDownPct(p), 1);
});

// A scripted wallet-made pool. Its transactions have the jsonParsed shape.
const S = { pool: 'POOL', symbol: 'TEST', creator: 'CREATOR', lpMint: 'LPMINT', solVault: 'VAULT', flaggedAt: Date.parse('2026-12-06T10:00:00Z') };
const F = S.flaggedAt;
const bal = (accountIndex, mint, owner, amount) => ({ accountIndex, mint, owner, uiTokenAmount: { amount: String(amount), decimals: 9 } });
function scriptedTx(sig, at, { lp, sol, signer = S.creator }) {
  return {
    blockTime: at / S_,
    meta: {
      err: null,
      preTokenBalances: [bal(1, S.lpMint, signer, lp[0]), bal(2, WSOL, S.pool, sol[0] * 1e9)],
      postTokenBalances: [bal(1, S.lpMint, signer, lp[1]), bal(2, WSOL, S.pool, sol[1] * 1e9)],
    },
    transaction: { signatures: [sig], message: { accountKeys: [signer, `${signer}_LP`, S.solVault].map((pubkey, i) => ({ pubkey, signer: i === 0, writable: true })) } },
  };
}
const history = (txs) => ({ txs, signatures: txs.map((t, i) => ({ signature: t.transaction.signatures[0], slot: i + 1, blockTime: t.blockTime, err: null })).reverse() });
const scriptedRecord = () => record({ pool: S }, { lpSupplyAtFlag: 1e13, lpSupplyNow: 1e13, lastSig: 'CREATE', peakSol: 100 });
const CREATE = scriptedTx('CREATE', F - 30 * MIN, { lp: [0, 1e13], sol: [0, 100] });
const RISE = [[F + 10 * S_, 1e13, 120], [F + 20 * S_, 1e13, 150], [F + 30 * S_, 1e13, 200]];
// A classified remove by the scripted pool's creator.
const remove = (sig, at, solBefore, solAfter, lpShare = 1) => ({
  sig, at, kind: 'remove', signers: [S.creator], feePayer: S.creator, byCreator: true, lpDelta: -lpShare * 1e13, lpShare,
  solBefore, solAfter, solOut: solBefore === null ? null : solBefore - solAfter, sellInTx: false,
});

test('scripted reads: rise, 40% partial, withdraw + sell, follow-up give one pull and one follow-up', async () => {
  const p = scriptedRecord();
  const { events, calls } = await watch(p, history([
    CREATE,
    scriptedTx('PARTIAL', F + 35 * S_, { lp: [1e13, 6e12], sol: [200, 120] }),
    scriptedTx('PULL', F + 55 * S_, { lp: [6e12, 6e11], sol: [125, 1.4] }),
    scriptedTx('FOLLOW', F + 3 * MIN, { lp: [6e11, 0], sol: [3, 0] }),
  ]), [
    ...RISE,
    [F + 40 * S_, 6e12, 120],
    [F + 50 * S_, 6e12, 125],
    [F + 60 * S_, 6e11, 1.4],
    [F + 70 * S_, 6e11, 3],
    [F + 3 * MIN + 5 * S_, 0, 0],
    [F + 3 * MIN + 15 * S_, 0, 0],
  ]);
  assert.deepEqual(events.map((e) => e.type), ['lp_change', 'pull', 'follow_up']);
  const pull = events[1];
  assert.equal(pull.at, F + 55 * S_);
  assert.equal(pull.t, F + 60 * S_);
  assert.equal(pull.shape, 'withdraw + sell');
  assert.equal(pull.byCreator, true);
  assert.equal(p.status, 'pulled');
  assert.deepEqual(p.pull.followUps, [{ sig: 'FOLLOW', at: F + 3 * MIN, solOut: 3 }]);
  assert.deepEqual(p.liq.map((e) => e.sig), ['PARTIAL', 'PULL', 'FOLLOW']);
  assert.equal(p.chain.peakSol, 200);
  assert.equal(calls.filter((c) => c.method === 'getSignaturesForAddress').length, 3); // the rise read nothing
  assert.equal(lpDownPct(p), 1);
});

test('scripted reads: without a sell, the pull is the remove that empties the vault, in steps', async () => {
  const p = scriptedRecord();
  const { events } = await watch(p, history([
    CREATE,
    scriptedTx('PARTIAL', F + 35 * S_, { lp: [1e13, 6e12], sol: [200, 120] }),
    scriptedTx('MOST', F + 55 * S_, { lp: [6e12, 6e11], sol: [125, 12.5] }),
    scriptedTx('REST', F + 3 * MIN, { lp: [6e11, 0], sol: [13, 0] }),
  ]), [...RISE, [F + 40 * S_, 6e12, 120], [F + 60 * S_, 6e11, 12.5], [F + 3 * MIN + 5 * S_, 0, 0]]);
  assert.deepEqual(events.map((e) => e.type), ['lp_change', 'lp_change', 'pull']);
  assert.equal(p.pull.sig, 'REST');
  assert.equal(p.pull.at, F + 3 * MIN);
  assert.equal(p.pull.shape, 'in steps');
});

test('a pump.fun pool with LP supply 0 is never marked pulled; selling empties it', async () => {
  const read = decodeWatch(WATCH.value, WATCH.pools).get(QXM.pool.pool); // real read: LP 0, 323.44 SOL
  const T = QXM.pool.flaggedAt + MIN;
  const p = record(QXM, { lpSupplyAtFlag: 0, lpSupplyNow: 0, lastSig: QXM.signatures[0].signature, peakSol: read.sol }, { lpBurned: true });
  const { events } = await watch(p, QXM, [[T, read.lpSupply, read.sol], [T + 10 * S_, 0, 40], [T + 20 * S_, 0, 12], [T + 30 * S_, 0, 11]]);
  assert.deepEqual(events.map((e) => e.type), ['emptied']);
  assert.equal(p.status, 'emptied');
  assert.equal(p.pull, null);
  // Even a remove that takes all the LP and SOL does not make a pull.
  const q = record(QXM, { lpSupplyAtFlag: 0, lpSupplyNow: 0, peakSol: read.sol }, { lpBurned: true });
  assert.deepEqual(applyLiquidity(q, [remove('X', T, 300, 0)], T + S_).events.map((e) => e.type), ['lp_change']);
  assert.equal(q.pull, null);
  assert.equal(q.status, 'trading');
});

test('pull shape: an earlier remove of 5% or more after the flag makes it in steps', () => {
  const shape = (share) => {
    const p = scriptedRecord();
    applyLiquidity(p, [remove('SOME', F + MIN, 200, 200 * (1 - share), share), remove('REST', F + 2 * MIN, 190, 0)], F + 3 * MIN);
    return [p.pull.sig, p.pull.shape];
  };
  assert.deepEqual(shape(0.05), ['REST', 'in steps']);
  assert.deepEqual(shape(0.04), ['REST', 'withdraw']);
  // A remove that leaves no LP and takes SOL out is a pull, even if SOL stays in the vault (LP burned before).
  const p = scriptedRecord();
  applyLiquidity(p, [remove('ALL', F + MIN, 12, 11)], F + 2 * MIN);
  assert.deepEqual([p.pull.sig, p.pull.shape, p.pull.solOut], ['ALL', 'withdraw', 1]);
  // With no peak known, the reference is the SOL before the first remove after the flag.
  const q = record({ pool: S }, { peakSol: null });
  applyLiquidity(q, [remove('MOST', F + MIN, 200, 8, 0.96)], F + 2 * MIN);
  assert.equal(q.pull?.sig, 'MOST');
});

test('a history read that fills a gap keeps block order; an older remove is no follow-up', () => {
  const p = scriptedRecord();
  const a = remove('A', F + MIN, 200, 190, 0.05);
  const b = remove('B', F + 2 * MIN, 190, 180, 0.05);
  const pull = remove('PULL', F + 3 * MIN, 180, 0);
  const c = remove('C', F + 4 * MIN, 0.5, 0);
  applyLiquidity(p, [b, pull], F + 4 * MIN);
  const { events } = applyLiquidity(p, [a, b, pull, c], F + 5 * MIN);
  assert.deepEqual(p.liq.map((e) => e.sig), ['A', 'B', 'PULL', 'C']);
  assert.deepEqual(events.map((e) => [e.type, e.sig]), [['lp_change', 'A'], ['follow_up', 'C']]);
  assert.equal(p.pull.shape, 'in steps');
});

test('removes that make no pull: vault already sold out, pool seen empty, after following stopped', () => {
  const soldOut = scriptedRecord();
  soldOut.chain.peakSol = 200;
  applyLiquidity(soldOut, [remove('DUST', F + MIN, 4, 0)], F + 2 * MIN);
  assert.equal(soldOut.pull, null);
  const seen = record({ pool: S }, { peakSol: 200 }, { seenEmpty: true });
  applyLiquidity(seen, [remove('R', F + MIN, 200, 0)], F + 2 * MIN);
  assert.equal(seen.pull, null);
  const stopped = record({ pool: S }, { peakSol: 200 }, { status: 'stopped', stoppedAt: F + 48 * 60 * MIN });
  applyLiquidity(stopped, [remove('LATE', F + 49 * 60 * MIN, 200, 0)], F + 50 * 60 * MIN, { backfill: true });
  assert.equal(stopped.pull, null);
});

// A PumpSwap withdraw always moves both vaults, so a remove that leaves the vault alone is the
// holder burning LP with the token program: the SOL stays in the pool, locked.
test('an LP burn takes no SOL: it is no pull, even when it leaves no LP', () => {
  const burn = {
    blockTime: (F + MIN) / S_,
    meta: { err: null, preTokenBalances: [bal(1, S.lpMint, S.creator, 1e13)], postTokenBalances: [bal(1, S.lpMint, S.creator, 0)] },
    transaction: { signatures: ['BURN'], message: { accountKeys: [S.creator, `${S.creator}_LP`, S.lpMint].map((pubkey, i) => ({ pubkey, signer: i === 0, writable: true })) } },
  };
  const c = classifyLiquidityTx(burn, S, 1e13);
  assert.deepEqual([c.kind, c.lpShare, c.solBefore, c.solOut, c.byCreator], ['remove', 1, null, null, true]);
  const p = scriptedRecord();
  const { events } = applyLiquidity(p, [c], F + 2 * MIN);
  assert.equal(p.pull, null);
  assert.equal(p.status, 'trading');
  assert.deepEqual(events.map((e) => e.type), ['lp_change']);
  // The vault in the transaction but unchanged reads the same.
  const q = scriptedRecord();
  applyLiquidity(q, [classifyLiquidityTx(scriptedTx('BURN2', F + MIN, { lp: [1e13, 0], sol: [200, 200] }), S, 1e13)], F + 2 * MIN);
  assert.equal(q.pull, null);
});

test('the same transactions decide the same pull in any order', async () => {
  const { rpc } = fakeRpc(QA);
  const r = await readLiquidity(rpc, record(QA));
  const now = Date.parse('2026-12-06T13:00:00Z');
  const oldestFirst = record(QA);
  applyLiquidity(oldestFirst, r.entries, now, { backfill: true });
  const newestFirst = record(QA);
  applyLiquidity(newestFirst, [...r.entries].reverse(), now, { backfill: true });
  assert.equal(newestFirst.pull.sig, sigOf(QA, '4nypN5gP'));
  assert.equal(newestFirst.pull.shape, 'withdraw + sell');
  assert.deepEqual(newestFirst.pull.followUps.map((f) => f.sig), [sigOf(QA, '3xVn93dw')]);
  assert.equal(newestFirst.chain.lastSig, sigOf(QA, '3xVn93dw'));
  assert.deepEqual(newestFirst, oldestFirst);
});

test('a pull taken from v1 is replaced by the first read on Solana, live or backfill', async () => {
  const v1 = {
    at: Date.parse('2026-12-06T08:30:34Z'), seenAt: null, sig: sigOf(QA, '4nypN5gP'), signers: null, feePayer: null,
    byCreator: null, solOut: null, shape: null, followUps: [], source: 'v1',
  };
  // The watch follows pools pulled in the last 10 min, so it can read a fresh v1 pull before the backfill does.
  const { rpc } = fakeRpc(QA);
  const p = record(QA, {}, { status: 'pulled', pull: v1 });
  const r = await readLiquidity(rpc, p);
  const { events } = applyLiquidity(p, r.entries, Date.parse('2026-12-06T08:35:00Z'), r);
  assert.deepEqual(events.map((e) => e.type), ['pull', 'follow_up']);
  assert.equal(p.pull.source, 'chain');
  assert.equal(p.pull.at, Date.parse('2026-12-06T08:30:34Z'));
  assert.deepEqual(p.pull.signers, [QA.pool.creator]);
  assert.equal(p.pull.seenAt, null); // first seen by v1, at a time the record does not have
  assert.equal(p.status, 'pulled');
  const done = JSON.stringify(p);
  const again = await readLiquidity(rpc, p);
  assert.deepEqual(applyLiquidity(p, again.entries, Date.now(), { ...again, backfill: true }).events, []);
  assert.equal(JSON.stringify(p), done);
});

test('an add by another wallet is an outside add; LP moved between wallets is a transfer', () => {
  const p = scriptedRecord();
  const add = classifyLiquidityTx(scriptedTx('ADD', F + MIN, { lp: [0, 1e11], sol: [200, 202], signer: 'OTHER' }), S, 1e13);
  assert.equal(add.kind, 'add');
  assert.equal(add.byCreator, false);
  const { events } = applyLiquidity(p, [add], F + 2 * MIN);
  assert.deepEqual(events.map((e) => [e.type, e.sig, e.at]), [['outside_add', 'ADD', F + MIN]]);
  assert.equal(p.liq[0].seenAt, F + 2 * MIN);
  assert.equal(p.chain.lpSupplyNow, 1e13 + 1e11);
  assert.equal(p.chain.lastSig, 'ADD');

  const move = scriptedTx('MOVE', F + 3 * MIN, { lp: [1e13, 0], sol: [202, 202] });
  move.transaction.message.accountKeys.push({ pubkey: 'OTHER_LP', signer: false, writable: true });
  move.meta.preTokenBalances.push(bal(3, S.lpMint, 'OTHER', 0));
  move.meta.postTokenBalances.push(bal(3, S.lpMint, 'OTHER', 1e13));
  const t = classifyLiquidityTx(move, S, 1e13 + 1e11);
  assert.equal(t.kind, 'transfer');
  assert.equal(t.lpDelta, 0);
  assert.equal(t.solOut, 0);
  // Neither a transfer nor an add by the creator is an event; both stay in p.liq.
  const own = classifyLiquidityTx(scriptedTx('OWN', F + 4 * MIN, { lp: [0, 1e11], sol: [202, 204] }), S, 1e13 + 1e11);
  assert.deepEqual(applyLiquidity(p, [t, own], F + 5 * MIN).events, []);
  assert.deepEqual(p.liq.map((e) => e.kind), ['add', 'transfer', 'add']);
});

test('needsRead: an LP move of 1% or more, or the vault under 5% of the peak before a pull', () => {
  const p = { pool: 'P', chain: { lpMint: 'M', solVault: 'V', lpSupplyNow: 1000, peakSol: 100 }, pull: null };
  assert.equal(needsRead(p, { lpSupply: 995, sol: 50 }), false);
  assert.equal(needsRead(p, { lpSupply: 990, sol: 50 }), true);
  assert.equal(needsRead(p, { lpSupply: 1000, sol: 4.9 }), true);
  assert.equal(needsRead({ ...p, pull: { at: 1 } }, { lpSupply: 1000, sol: 1 }), false);
  const empty = { ...p, chain: { ...p.chain, lpSupplyNow: 0 } };
  assert.equal(needsRead(empty, { lpSupply: 0, sol: 50 }), false);
  assert.equal(needsRead(empty, { lpSupply: 1, sol: 50 }), true);
  assert.equal(needsRead({ ...p, chain: { ...p.chain, lpSupplyNow: null } }, { lpSupply: 1000, sol: 50 }), true);
  assert.equal(needsRead({ pool: 'P', chain: null }, { lpSupply: 1, sol: 1 }), false);
});

test('emptiedCheck: two low reads in a row with no LP change', () => {
  const p = { pool: 'P', status: 'trading', pull: null, chain: { lpMint: 'M', solVault: 'V', lpSupplyNow: 1000, peakSol: 100 } };
  const low = { lpSupply: 1000, sol: 4 };
  assert.equal(emptiedCheck(p, low, { lpSupply: 1000, sol: 4.9 }), true);
  assert.equal(emptiedCheck(p, low, { lpSupply: 1000, sol: 5 }), false);
  assert.equal(emptiedCheck(p, low, null), false);
  assert.equal(emptiedCheck(p, { lpSupply: 900, sol: 4 }, { lpSupply: 900, sol: 4 }), false); // LP moved, not read yet
  assert.equal(emptiedCheck(p, low, { lpSupply: 1001, sol: 4 }), false);
  assert.equal(emptiedCheck({ ...p, status: 'pulled' }, low, low), false);
});

test('lpDownPct compares the LP supply now with the flag', () => {
  assert.equal(lpDownPct({ chain: { lpSupplyAtFlag: 1000, lpSupplyNow: 600 } }), 0.4);
  assert.equal(lpDownPct({ chain: { lpSupplyAtFlag: 0, lpSupplyNow: 0 } }), null);
  assert.equal(lpDownPct({ chain: { lpSupplyAtFlag: 1000, lpSupplyNow: null } }), null);
});

test('liquiditySignatures pages back to the start or to until; getTx asks for jsonParsed', async () => {
  const { rpc, calls } = fakeRpc(XM);
  const all = await liquiditySignatures(rpc, XM.pool.lpMint, { limit: 2 });
  assert.deepEqual(all.map((s) => s.signature), XM.signatures.map((s) => s.signature));
  assert.deepEqual(all[0].err, XM.signatures[0].err);
  assert.equal(calls.length, 4); // pages of 2, 2, 2 and 1
  assert.deepEqual(calls[1].params, [XM.pool.lpMint, { limit: 2, commitment: 'confirmed', before: XM.signatures[1].signature }]);
  assert.equal(calls[0].lane, 'bg');
  const since = await liquiditySignatures(rpc, XM.pool.lpMint, { until: XM.signatures[3].signature, lane: 'check' });
  assert.deepEqual(since.map((s) => s.signature), XM.signatures.slice(0, 3).map((s) => s.signature));
  assert.equal(calls.at(-1).lane, 'check');
  const sig = XM.signatures[1].signature;
  assert.equal((await getTx(rpc, sig)).transaction.signatures[0], sig);
  assert.deepEqual(calls.at(-1), { method: 'getTransaction', params: [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }], lane: 'bg' });
});

// Transactions that list the LP mint and move nothing (anyone can send them, at the base fee).
const junk = (n, from) => Array.from({ length: n }, (_, i) => scriptedTx(`JUNK${i + 1}`, from + i * S_, { lp: [1e13, 1e13], sol: [200, 200], signer: 'OTHER' }));
const JUNK_HISTORY = history([CREATE, ...junk(30, F + 10 * S_), scriptedTx('PULL', F + MIN, { lp: [1e13, 0], sol: [200, 0.5] })]);

test('junk on the LP mint: a read skips what the watch saw unchanged, reads at most maxTxs at a time and goes on from there', async () => {
  // The watch read the LP supply unchanged at slot 31, after the 30 junk transactions: only the pull is read.
  const p = scriptedRecord();
  const { rpc, calls } = fakeRpc(JUNK_HISTORY);
  const r = await readLiquidity(rpc, p, { afterSlot: 31 });
  assert.deepEqual(r.entries.map((e) => e.sig), ['PULL']);
  assert.deepEqual([r.lastSig, r.lpSupply, r.done, r.other, r.fromStart], ['PULL', 0, true, 0, false]);
  assert.equal(calls.filter((c) => c.method === 'getTransaction').length, 1);
  applyLiquidity(p, r.entries, F + 2 * MIN, r);
  assert.deepEqual([p.status, p.pull.sig], ['pulled', 'PULL']);

  // Without that read: 12 at a time, each read going on from the last. The junk is counted, not kept.
  const q = scriptedRecord();
  const slow = fakeRpc(JUNK_HISTORY);
  const reads = [];
  for (let i = 0; i < 5 && !q.pull; i++) {
    const x = await readLiquidity(slow.rpc, q, { maxTxs: 12 });
    applyLiquidity(q, x.entries, F + 2 * MIN, x);
    reads.push([x.lastSig, x.done, x.other]);
  }
  assert.deepEqual(reads, [['JUNK12', false, 12], ['JUNK24', false, 12], ['PULL', true, 6]]);
  assert.deepEqual(q.liq.map((e) => e.sig), ['PULL']);
  assert.equal(q.chain.otherTxs, 30);
  assert.equal(slow.calls.filter((c) => c.method === 'getTransaction').length, 31); // each transaction read once
});

test('a failed call keeps what was read: the next read goes on from it; a read with no progress throws', async () => {
  const p = scriptedRecord();
  const { rpc } = fakeRpc(JUNK_HISTORY);
  let n = 0;
  const flaky = async (method, params, opts) => {
    if (method === 'getTransaction' && ++n === 5) throw Object.assign(new Error('rpc getTransaction HTTP 429'), { status: 429 });
    return rpc(method, params, opts);
  };
  const r = await readLiquidity(flaky, p);
  assert.deepEqual([r.lastSig, r.done, r.other, r.error?.status], ['JUNK4', false, 4, 429]);
  applyLiquidity(p, r.entries, F + 2 * MIN, r);
  const again = await readLiquidity(flaky, p);
  assert.deepEqual([again.entries.map((e) => e.sig), again.other, again.done], [['PULL'], 26, true]);
  const down = async (method, params, opts) => {
    if (method === 'getTransaction') throw Object.assign(new Error('rpc getTransaction HTTP 429'), { status: 429 });
    return rpc(method, params, opts);
  };
  await assert.rejects(readLiquidity(down, scriptedRecord()), /HTTP 429/);
});

test('liquiditySignatures with afterSlot stops paging at that slot', async () => {
  const { rpc, calls } = fakeRpc(XM);
  const cut = XM.signatures[3];
  const out = await liquiditySignatures(rpc, XM.pool.lpMint, { limit: 2, afterSlot: cut.slot });
  assert.deepEqual(out.map((s) => s.signature), XM.signatures.filter((s) => s.slot > cut.slot).map((s) => s.signature));
  assert.equal(calls.length, 2);
  assert.deepEqual(Object.keys(out[0]), ['signature', 'slot', 'blockTime', 'err']);
});

test('transfers past the newest 200 are not kept; adds and removes always are', () => {
  const p = scriptedRecord();
  const transfer = (i) => ({ sig: `T${i}`, at: F + i * S_, kind: 'transfer', signers: [S.creator], feePayer: S.creator, byCreator: true, lpDelta: 0, lpShare: 0, solBefore: null, solAfter: null, solOut: null, sellInTx: false });
  applyLiquidity(p, [...Array.from({ length: 205 }, (_, i) => transfer(i)), remove('SOME', F + 3 * S_, 200, 190, 0.05)], F + 5 * MIN);
  assert.equal(p.liq.length, 201);
  assert.deepEqual([p.liq[0].sig, p.liq[1].sig, p.liq.at(-1).sig], ['SOME', 'T5', 'T204']);
  applyLiquidity(p, [transfer(205)], F + 6 * MIN);
  assert.deepEqual([p.liq.length, p.liq[1].sig], [201, 'T6']);
});

test('findPull: the record\'s rule on a few transactions; earlier steps unknown when the pull is the oldest read', () => {
  const [a, b, pull, c] = [remove('A', F + MIN, 200, 120, 0.4), remove('B', F + 2 * MIN, 120, 119, 0.01), remove('PULL', F + 3 * MIN, 119, 1, 0.98), remove('C', F + 4 * MIN, 1, 0)];
  const found = findPull([c, pull, b, a]);
  assert.deepEqual([found.sig, found.shape, found.followUps.map((f) => f.sig)], ['PULL', 'in steps', ['C']]);
  assert.deepEqual([findPull([c, pull]).sig, findPull([c, pull]).shape], ['PULL', null]);
  // Anchored on a flag: removes before it do not count.
  assert.equal(findPull([a, pull], { flaggedAt: F + 2 * MIN }).shape, 'withdraw');
  assert.equal(findPull([c], { peakSol: 200 }), null); // a vault already near empty: no pull
});

test('pullBeforeFlag: the remove that took the LP to 0 before the flag, with steps in the 10 min before it', () => {
  const add = { sig: 'ADD', at: F - 50 * MIN, kind: 'add', lpDelta: 1e13, lpShare: null, byCreator: true };
  const part = { ...remove('PART', F - 20 * MIN, 200, 120, 0.4), lpDelta: -4e12 }; // 15 min before the rest
  const rest = { ...remove('REST', F - 5 * MIN, 120, 0, 1), lpDelta: -6e12 };
  const p = record({ pool: S }, {}, { liq: [add, part, rest] });
  const pull = pullBeforeFlag(p);
  assert.deepEqual([pull.sig, pull.at, pull.seenAt, pull.source, pull.byCreator, pull.shape], ['REST', F - 5 * MIN, null, 'chain', true, 'withdraw']);
  assert.equal(pullBeforeFlag({ ...p, liq: [add, { ...part, at: F - 9 * MIN }, rest] }).shape, 'in steps');
  assert.equal(pullBeforeFlag({ ...p, liq: [add, part, rest, { ...add, sig: 'AGAIN', at: F - MIN }] }), null); // added again before the flag
  assert.equal(pullBeforeFlag({ ...p, liq: [add, part] }), null);
  assert.equal(historyFromCreation(p), true);
  assert.equal(historyFromCreation({ ...p, liq: [rest] }), true);
  assert.equal(historyFromCreation({ ...p, liq: [{ ...rest, at: F + MIN }] }), false);
});
