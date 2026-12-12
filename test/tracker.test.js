import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Tracker, addSolPoint, thinSol } from '../src/tracker.js';
import { Store } from '../src/store.js';
import { createApp, runningServer } from '../src/app.js';
import { config } from '../src/config.js';
import { classifyLiquidityTx } from '../src/chain.js';
import { poolRow } from '../src/signals.js';
import { backfillTargets } from '../src/backfill.js';
import { counted, notCountedReason } from '../src/record.js';
import { flagsPayload } from '../src/flags.js';

// Real replies (test/fixtures/chain, check, creators and record); only the watch reads are scripted.
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const QA = fixture('chain/quantum-ai.json');
const ALM = fixture('chain/alm.json');
const QXM = fixture('chain/qxm.json');
const WATCH = fixture('chain/watch.json');
const RPC = Object.fromEntries(fixture('check/rpc.json').replies.map((r) => [r.name, r]));
const CG = Object.fromEntries(fixture('check/cg.json').replies.map((r) => [r.name, r]));
const GPA = fixture('creators/gpa-dxxvv4et.json');
const GPA_EMPTY = fixture('creators/gpa-empty.json');
const V1 = fixture('record/v1-records.json').pools;

const S_ = 1000;
const MIN = 60_000;
const quiet = { info() {}, warn() {}, error() {} };
const at = (iso) => Date.parse(iso);
const sigOf = (f, prefix) => f.signatures.find((s) => s.signature.startsWith(prefix)).signature;
const classify = (f, prefix) => {
  const sig = sigOf(f, prefix);
  return classifyLiquidityTx(f.txs.find((t) => t.transaction.signatures[0] === sig), f.pool, f.lpSupplyBefore[sig]);
};
const sentAt = (r) => Date.parse(r._source.match(/at (\S+Z)/)[1]);
const noCg = { megafilter: async () => ({ data: [] }), pools: async () => ({ data: [] }), liquidityEvents: async () => ({ data: [] }) };

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-tracker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const onDisk = (dir, pool) => JSON.parse(fs.readFileSync(path.join(dir, 'pools', `${pool}.json`), 'utf8'));
const eventLines = (dir) => {
  const file = path.join(dir, 'events.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

// jsonParsed accounts in the shape of a saved getMultipleAccounts reply, with a scripted LP mint supply
// and SOL vault balance.
const mintAcc = (supply) => {
  const a = structuredClone(WATCH.value[0]);
  a.data.parsed.info.supply = String(supply);
  return a;
};
const vaultAcc = (sol) => {
  const a = structuredClone(WATCH.value[1]);
  a.data.parsed.info.tokenAmount.amount = String(Math.round(sol * 1e9));
  return a;
};

// A v2 record as adopt() leaves it, from a chain fixture's pool fields.
function record(f, chain = {}, over = {}) {
  const { pool, symbol, creator, lpMint, solVault, flaggedAt, solAtFlag, canonical = false } = f.pool;
  return {
    pool, symbol, flaggedAt, ruleVersion: 1, walletMade: !canonical, lpBurned: canonical, coldStart: false, seenEmpty: false,
    chain: { creator, canonical, lpMint, solVault, lpSupplyAtFlag: null, lpSupplyNow: null, solAtFlag, peakSol: solAtFlag ?? null, solNow: solAtFlag, solAt: flaggedAt, lastSig: null, ...chain },
    sol: [], liq: [], pull: null, status: 'trading', emptiedAt: null, stoppedAt: null, changedAt: flaggedAt,
    ...over,
  };
}

// Solana as of clock.t: each fixture's LP-mint history (signatures up to clock.t), the scripted watch
// accounts, and saved replies for other calls.
function fakeChain(clock, { histories = [], accounts = new Map(), saved = [], sigs = null } = {}) {
  const calls = [];
  const net = { failWatch: false, slot: 1 };
  const byMint = new Map(histories.map((f) => [f.pool.lpMint, f]));
  const rpc = async (method, params, opts = {}) => {
    calls.push({ method, lane: opts.lane, params, t: clock.t });
    if (method === 'getSignaturesForAddress') {
      if (sigs) return sigs(params);
      const f = byMint.get(params[0]);
      const seen = f ? f.signatures.filter((s) => s.blockTime * S_ <= clock.t) : [];
      const { before, until, limit } = params[1];
      let list = before ? seen.slice(seen.findIndex((s) => s.signature === before) + 1) : seen;
      const stop = until ? list.findIndex((s) => s.signature === until) : -1;
      if (stop >= 0) list = list.slice(0, stop);
      return list.slice(0, limit);
    }
    if (method === 'getTransaction') {
      for (const f of histories) {
        const tx = f.txs.find((x) => x.transaction.signatures[0] === params[0]);
        if (tx) return tx.blockTime * S_ <= clock.t ? tx : null;
      }
      return null;
    }
    const hit = saved.find((r) => r.method === method && JSON.stringify(r.params[0]) === JSON.stringify(params[0]));
    if (hit) return hit.result;
    if (method === 'getMultipleAccounts') {
      if (opts.lane === 'watch' && net.failWatch) throw Object.assign(new Error('rpc getMultipleAccounts HTTP 429'), { status: 429 });
      return { context: { slot: net.slot }, value: params[0].map((k) => accounts.get(k) ?? null) };
    }
    if (method === 'getProgramAccounts') return params[1].filters[1].memcmp.bytes === GPA.wallet ? GPA.result : GPA_EMPTY.result;
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, calls, net };
}

function makeTracker(dir, clock, rpc, over = {}) {
  const store = new Store(dir, { log: quiet });
  const tracker = new Tracker({ store, dataDir: dir, rpc, rpcStats: () => ({}), cg: noCg, now: () => clock.t, log: quiet, config, backfillOnStart: false, ...over });
  return { store, tracker };
}

function seed(dir, pools) {
  const s = new Store(dir, { log: quiet });
  for (const p of pools) s.save(p);
}

// One watch run and the liquidity reads it started.
async function watchOnce(tracker) {
  await tracker.watch();
  await tracker.settle();
}

test('the watch finds a pull in a real transaction: saved at once, changedAt, events.jsonl with seenAt; then a follow-up', async (t) => {
  const dir = folder(t);
  const atFlag = QA.lpSupplyBefore[sigOf(QA, '4nypN5gP')];
  seed(dir, [record(QA, { lpSupplyAtFlag: atFlag, lpSupplyNow: atFlag, lastSig: sigOf(QA, 'eCoRKSC5') })]);
  const clock = { t: at('2026-12-06T08:00:00Z') };
  const accounts = new Map();
  const { rpc, calls } = fakeChain(clock, { histories: [QA], accounts });
  const { store, tracker } = makeTracker(dir, clock, rpc);
  tracker.start({ timers: false });
  const read = (iso, lp, sol) => {
    clock.t = at(iso);
    accounts.set(QA.pool.lpMint, mintAcc(lp));
    accounts.set(QA.pool.solVault, vaultAcc(sol));
    return watchOnce(tracker);
  };
  const pull = classify(QA, '4nypN5gP');

  await read('2026-12-06T08:30:30Z', atFlag, pull.solBefore); // just before the pull: no LP change
  assert.equal(calls.filter((c) => c.method !== 'getMultipleAccounts').length, 0);
  assert.equal(onDisk(dir, QA.pool.pool).status, 'trading');

  await read('2026-12-06T08:30:44Z', 1288409872663, 2.590876842); // 10 s after the pull's block
  const saved = onDisk(dir, QA.pool.pool); // saved at once, no flush
  assert.equal(saved.status, 'pulled');
  assert.deepEqual([saved.pull.sig, saved.pull.at, saved.pull.seenAt, saved.pull.source], [pull.sig, at('2026-12-06T08:30:34Z'), at('2026-12-06T08:30:44Z'), 'chain']);
  assert.deepEqual([saved.pull.signers, saved.pull.byCreator, saved.pull.shape], [[QA.pool.creator], true, 'withdraw + sell']);
  assert.equal(saved.changedAt, at('2026-12-06T08:30:44Z'));
  assert.equal(saved.chain.peakSol, pull.solBefore);
  assert.deepEqual(eventLines(dir), [{
    type: 'pull', t: at('2026-12-06T08:30:44Z'), pool: QA.pool.pool, symbol: 'Quantum AI', sig: pull.sig, at: pull.at,
    signers: [QA.pool.creator], byCreator: true, solOut: pull.solOut, lpShare: pull.lpShare, shape: 'withdraw + sell', seenAt: at('2026-12-06T08:30:44Z'),
  }]);

  // Pulled 2 min ago: still followed, so the last 10% of the LP removed is a follow-up.
  await read('2026-12-06T08:32:49Z', 0, 2e-9);
  const p = store.get(QA.pool.pool);
  assert.deepEqual(p.pull.followUps.map((f) => [f.sig, f.at]), [[sigOf(QA, '3xVn93dw'), at('2026-12-06T08:32:39Z')]]);
  assert.equal(p.changedAt, at('2026-12-06T08:32:49Z'));
  assert.deepEqual(eventLines(dir).map((e) => [e.type, e.seenAt, e.at]), [['pull', at('2026-12-06T08:30:44Z'), pull.at], ['follow_up', at('2026-12-06T08:32:49Z'), at('2026-12-06T08:32:39Z')]]);
  assert.equal(onDisk(dir, QA.pool.pool).pull.followUps.length, 0); // other changes wait for the minute flush
  tracker.flush();
  assert.equal(onDisk(dir, QA.pool.pool).pull.followUps.length, 1);
  assert.equal(p.chain.lpSupplyNow, 0);
  assert.equal(p.chain.lastSig, sigOf(QA, '3xVn93dw'));
  assert.deepEqual(p.sol.map((x) => x[1]), [pull.solBefore, 2.590876842, 2e-9]);
  // Every read on the watch lane; 11 min after the pull the pool is no longer read.
  assert.ok(calls.every((c) => c.lane === 'watch'));
  clock.t = at('2026-12-06T08:41:35Z');
  const n = calls.length;
  await watchOnce(tracker);
  assert.equal(calls.length, n);
  assert.deepEqual(tracker.stats().signers, { read: 1, pulls: 1 });
});

test('a slow liquidity read does not hold up the next watch reads; it finishes the pull when its transaction comes', async (t) => {
  const dir = folder(t);
  const atFlag = QA.lpSupplyBefore[sigOf(QA, '4nypN5gP')];
  seed(dir, [record(QA, { lpSupplyAtFlag: atFlag, lpSupplyNow: atFlag, lastSig: sigOf(QA, 'eCoRKSC5') })]);
  const clock = { t: at('2026-12-06T08:30:00Z') };
  const accounts = new Map([[QA.pool.lpMint, mintAcc(1288409872663)], [QA.pool.solVault, vaultAcc(2.590876842)]]);
  const chain = fakeChain(clock, { histories: [QA], accounts });
  let release;
  const held = new Promise((r) => { release = r; });
  const rpc = async (method, params, opts) => {
    if (method === 'getTransaction') await held; // the RPC is slow to return the pull
    return chain.rpc(method, params, opts);
  };
  const { store, tracker } = makeTracker(dir, clock, rpc);
  tracker.start({ timers: false });
  clock.t = at('2026-12-06T08:30:44Z');
  await tracker.watch();
  assert.equal(tracker.liqReads.size, 1);
  for (const [iso, sol] of [['2026-12-06T08:30:54Z', 2.59], ['2026-12-06T08:31:04Z', 2.58]]) {
    clock.t = at(iso);
    accounts.set(QA.pool.solVault, vaultAcc(sol));
    await tracker.watch(); // returns with the read still waiting
    assert.equal(store.get(QA.pool.pool).chain.solNow, sol);
  }
  assert.equal(store.get(QA.pool.pool).status, 'trading');
  assert.equal(chain.calls.filter((c) => c.method === 'getSignaturesForAddress').length, 1); // one read per pool at a time
  release();
  await tracker.settle();
  const p = onDisk(dir, QA.pool.pool);
  assert.deepEqual([p.status, p.pull.sig, p.pull.seenAt, p.changedAt], ['pulled', sigOf(QA, '4nypN5gP'), at('2026-12-06T08:31:04Z'), at('2026-12-06T08:31:04Z')]);
  assert.equal(tracker.liqReads.size, 0);
});

test('two low reads with no LP change mark a pump.fun pool emptied, saved at once with an event', async (t) => {
  const dir = folder(t);
  const newest = QXM.signatures[0].signature;
  seed(dir, [record(QXM, { lpSupplyAtFlag: 0, lpSupplyNow: 0, lastSig: newest })]);
  const clock = { t: at('2026-12-06T15:00:00Z') };
  const accounts = new Map();
  const { rpc } = fakeChain(clock, { histories: [QXM], accounts });
  const { store, tracker } = makeTracker(dir, clock, rpc);
  tracker.start({ timers: false });
  const read = (time, sol) => {
    clock.t = time;
    accounts.set(QXM.pool.lpMint, mintAcc(0));
    accounts.set(QXM.pool.solVault, vaultAcc(sol));
    return watchOnce(tracker);
  };
  const T = at('2026-12-06T15:00:10Z');
  await read(T, 323.443073996); // the saved watch read of QXM
  await read(T + 10 * S_, 10.5); // under 5% of the peak: the LP history is read, nothing new
  assert.equal(store.get(QXM.pool.pool).status, 'trading');
  await read(T + 20 * S_, 9.9);
  const p = onDisk(dir, QXM.pool.pool);
  assert.deepEqual([p.status, p.emptiedAt, p.pull, p.changedAt], ['emptied', T + 10 * S_, null, T + 20 * S_]);
  assert.deepEqual(eventLines(dir), [{ type: 'emptied', t: T + 20 * S_, pool: QXM.pool.pool, symbol: 'QXM', at: T + 10 * S_, seenAt: T + 20 * S_ }]);
});

test('after 3 failed watch reads track() reads the vault (v1 rule); the watch then reads the pull on Solana', async (t) => {
  const dir = folder(t);
  const atFlag = ALM.lpSupplyBefore[sigOf(ALM, '2wbky8ha')];
  seed(dir, [record(ALM, { lpSupplyAtFlag: atFlag, lpSupplyNow: atFlag, lastSig: sigOf(ALM, '4Qy5YeVE') })]);
  const pull = classify(ALM, '2wbky8ha');
  const clock = { t: at('2026-12-06T05:20:00Z') };
  const accounts = new Map([[ALM.pool.solVault, vaultAcc(pull.solAfter)]]);
  const { rpc, calls, net } = fakeChain(clock, { histories: [ALM], accounts });
  const { store, tracker } = makeTracker(dir, clock, rpc);
  tracker.start({ timers: false });
  net.failWatch = true;
  const vaultReads = () => calls.filter((c) => c.method === 'getMultipleAccounts' && c.lane === 'bg').length;

  await watchOnce(tracker);
  clock.t += 10 * S_;
  await watchOnce(tracker);
  clock.t = at('2026-12-06T05:21:00Z');
  await tracker.track();
  assert.equal(vaultReads(), 0); // two failures are not enough
  clock.t = at('2026-12-06T05:27:00Z');
  await watchOnce(tracker);
  assert.ok(tracker.problems.watch);
  clock.t = at('2026-12-06T05:27:30Z');
  await tracker.track();
  assert.equal(vaultReads(), 1);
  const p = onDisk(dir, ALM.pool.pool);
  assert.equal(p.status, 'pulled');
  assert.deepEqual(p.pull, { at: null, seenAt: at('2026-12-06T05:27:30Z'), sig: null, signers: null, feePayer: null, byCreator: null, solOut: null, shape: null, followUps: [], source: 'v1' });
  assert.equal(p.changedAt, at('2026-12-06T05:27:30Z'));
  assert.deepEqual(eventLines(dir), [{ type: 'pull', t: at('2026-12-06T05:27:30Z'), pool: ALM.pool.pool, symbol: 'ALM', at: null, signers: null, byCreator: null, solOut: null, seenAt: at('2026-12-06T05:27:30Z') }]);

  // The watch works again within 10 min: the LP supply moved, so the history is read and the pull
  // gets its transaction, time and signers; it keeps the time the vault read first saw it.
  net.failWatch = false;
  accounts.set(ALM.pool.lpMint, mintAcc(0));
  clock.t = at('2026-12-06T05:28:00Z');
  await watchOnce(tracker);
  const after = store.get(ALM.pool.pool);
  assert.deepEqual([after.pull.source, after.pull.sig, after.pull.at, after.pull.seenAt, after.pull.byCreator], ['chain', pull.sig, pull.at, at('2026-12-06T05:27:30Z'), true]);
  assert.deepEqual(after.pull.signers, [ALM.pool.creator]);
  assert.equal(onDisk(dir, ALM.pool.pool).pull.source, 'chain');
  assert.deepEqual(eventLines(dir).map((e) => [e.type, e.seenAt, e.sig ?? null]), [['pull', at('2026-12-06T05:27:30Z'), null], ['pull', at('2026-12-06T05:28:00Z'), pull.sig]]);
  assert.equal(tracker.problems.watch, undefined);
});

test('a good watch read in the last minute keeps track() off the vault', async (t) => {
  const dir = folder(t);
  const atFlag = ALM.lpSupplyBefore[sigOf(ALM, '2wbky8ha')];
  seed(dir, [record(ALM, { lpSupplyAtFlag: atFlag, lpSupplyNow: atFlag, lastSig: sigOf(ALM, '4Qy5YeVE') })]);
  const clock = { t: at('2026-12-06T05:00:00Z') };
  const accounts = new Map([[ALM.pool.lpMint, mintAcc(atFlag)], [ALM.pool.solVault, vaultAcc(classify(ALM, '2wbky8ha').solBefore)]]);
  const { rpc, calls, net } = fakeChain(clock, { histories: [ALM], accounts });
  const { tracker } = makeTracker(dir, clock, rpc);
  tracker.start({ timers: false });
  net.failWatch = true;
  for (let i = 0; i < 3; i++) {
    await watchOnce(tracker);
    clock.t += 10 * S_;
  }
  net.failWatch = false;
  await watchOnce(tracker);
  net.failWatch = true;
  for (let i = 0; i < 3; i++) {
    clock.t += 10 * S_;
    await watchOnce(tracker);
  }
  clock.t += 20 * S_; // 50 s after the good read
  await tracker.track();
  assert.equal(calls.filter((c) => c.method === 'getMultipleAccounts' && c.lane === 'bg').length, 0);
});

// A scan at the time the Bill Gates pool's saved reply was sent, when it met the flag rule.
function scanSetup(t, { state = null, pools = [] } = {}) {
  const dir = folder(t);
  seed(dir, pools);
  if (state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  const clock = { t: sentAt(CG.BG_pool_multi) };
  const cg = { megafilter: async () => CG.BG_pool_multi.reply, pools: async () => CG.BG_pool_multi.reply, liquidityEvents: async () => ({ data: [] }) };
  const { rpc, calls } = fakeChain(clock, { saved: [RPC.BG_pool_info, RPC.BG_lp_vault] });
  const queued = [];
  const creators = { get: () => null, enqueue: (w) => queued.push(w), stop: async () => {}, flush: () => {}, stats: () => ({}) };
  const { store, tracker } = makeTracker(dir, clock, rpc, { cg, creators });
  return { dir, clock, store, tracker, calls, queued };
}

for (const [gapMin, late] of [[14, false], [20, true]]) {
  test(`a scan ${gapMin} min after the previous one (a restart) marks its flags coldStart ${late}`, async (t) => {
    const T = sentAt(CG.BG_pool_multi);
    const s = scanSetup(t, { state: { lastScanAt: T - gapMin * MIN, lastWatchAt: T - gapMin * MIN, watchSince: T - 60 * MIN, gaps: [] } });
    s.tracker.start({ timers: false });
    await s.tracker.scan();
    const pool = '9g86ugFr5WvqxVjavzey9g2acEeMzbgtFH7PUXcCuSp1';
    const p = onDisk(s.dir, pool);
    assert.equal(p.coldStart, late);
    assert.deepEqual([p.walletMade, p.lpBurned, p.seenEmpty, p.status, p.flaggedAt, p.changedAt], [true, false, false, 'trading', T, T]);
    assert.deepEqual([p.chain.lpSupplyAtFlag, p.chain.solAtFlag, p.chain.lastSig, p.chain.lpSupplyNow], [26457513110545, 941.088923447, null, null]);
    assert.deepEqual([p.last.buys24h, p.last.sells24h, p.last.traders24h], [4535, 2588, 1956]);
    assert.deepEqual(eventLines(s.dir), [{ type: 'flag', t: T, pool, symbol: 'Bill Gates', at: T, reasons: ['traded 25 times its liquidity in 40 minutes', '1,955 wallets bought, 15 sold'], seenAt: T }]);
    assert.deepEqual(s.queued, ['9rce4Cjij9oWqmgKYW151LtuF7CKbZzZKdbZ9zLUoHbi']); // the creator, queued at the flag
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'state.json'), 'utf8')).lastScanAt, T);
    assert.ok(s.calls.every((c) => c.lane === 'bg'));
  });
}

test('without state.json the previous scan is the newest flag or check in the folder; an empty folder\'s first scan is late', async (t) => {
  const v1 = scanSetup(t, { pools: V1 });
  const newest = Math.max(...V1.flatMap((p) => [p.flaggedAt, p.last.at]));
  assert.equal(v1.tracker.previousScanAt(), newest);
  await v1.tracker.scan();
  assert.equal(v1.store.get('9g86ugFr5WvqxVjavzey9g2acEeMzbgtFH7PUXcCuSp1').coldStart, true); // 2.7 h after 11:46
  assert.equal(v1.tracker.previousScanAt(), sentAt(CG.BG_pool_multi));

  const empty = scanSetup(t);
  assert.equal(empty.tracker.previousScanAt(), null);
  await empty.tracker.scan();
  assert.equal(empty.store.get('9g86ugFr5WvqxVjavzey9g2acEeMzbgtFH7PUXcCuSp1').coldStart, true);
});

test('adopt stores lastSig and lpSupplyNow together, or leaves both null when a transaction came in between', async (t) => {
  const qxm = CG.QXM_token_pools.reply;
  const inc = new Map(qxm.included.map((i) => [i.id, i.attributes]));
  const r = poolRow(qxm.data.find((d) => d.attributes.address === QXM.pool.pool), inc);
  const T = sentAt(CG.QXM_token_pools);
  for (const race of [false, true]) {
    const dir = folder(t);
    const clock = { t: T };
    let n = 0;
    // getSignaturesForAddress(limit 1) before and after the supply read; in the race the newest differs.
    const sigs = () => [race && n++ === 0 ? QXM.signatures[1] : QXM.signatures[0]];
    const { rpc, calls } = fakeChain(clock, { saved: [RPC.QXM_pool_info, RPC.QXM_lp_vault], sigs });
    const { tracker } = makeTracker(dir, clock, rpc);
    const p = await tracker.adopt(r, ['test'], T, false);
    const asked = calls.filter((c) => c.method === 'getSignaturesForAddress').map((c) => c.params[1]);
    assert.deepEqual(asked, [{ limit: 1, commitment: 'confirmed' }, { limit: 1, commitment: 'confirmed', minContextSlot: RPC.QXM_lp_vault.result.context.slot }]);
    assert.deepEqual([p.chain.lastSig, p.chain.lpSupplyNow], race ? [null, null] : [QXM.signatures[0].signature, 0]);
    assert.deepEqual([p.walletMade, p.lpBurned, p.chain.canonical, p.chain.solIsBase, p.chain.lpSupplyAtFlag], [false, true, true, false, 0]);
    assert.equal(p.chain.solAtFlag, 354.02951699);
  }
});

test('a restart more than 60 s after the last watch read is a gap; state.json keeps lastWatchAt and watchSince', async (t) => {
  for (const [ago, gaps] of [[20 * MIN, 1], [30 * S_, 0]]) {
    const dir = folder(t);
    const T = at('2026-12-06T15:00:00Z');
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ lastScanAt: T - ago, lastWatchAt: T - ago, watchSince: T - 5 * MIN - ago, gaps: [] }));
    const clock = { t: T };
    const { rpc } = fakeChain(clock);
    const { tracker } = makeTracker(dir, clock, rpc);
    tracker.start({ timers: false });
    await watchOnce(tracker); // no pool to follow: the watch still ran
    await tracker.stop();
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(state.lastWatchAt, T);
    assert.equal(state.watchSince, T - 5 * MIN - ago);
    assert.deepEqual(state.gaps, gaps ? [{ from: T - ago, to: T, why: 'restart' }] : []);
  }
});

test('creators: queued on start when unread, and again 10 min after a pull; a changed read stamps their pools', async (t) => {
  const dir = folder(t);
  const qa = record(QA, {}, {
    status: 'pulled',
    pull: { at: at('2026-12-06T08:30:34Z'), seenAt: at('2026-12-06T08:30:44Z'), sig: sigOf(QA, '4nypN5gP'), signers: [QA.pool.creator], feePayer: QA.pool.creator, byCreator: true, solOut: 233.273172153, shape: 'withdraw + sell', followUps: [], source: 'chain' },
  });
  seed(dir, [qa, record(QXM)]);
  const clock = { t: at('2026-12-06T08:35:00Z') };
  const entries = new Map();
  const queued = [];
  const creators = { get: (w) => entries.get(w) ?? null, enqueue: (w) => queued.push([w, clock.t]) > 0, stop: async () => {}, flush: () => {}, stats: () => ({}) };
  const { store, tracker } = makeTracker(dir, clock, fakeChain(clock).rpc, { creators });
  tracker.start({ timers: false });
  assert.deepEqual(queued, [[QA.pool.creator, clock.t]]); // QXM's creator is pump.fun's pool authority
  // A read by the rule before lpstate.js with pools counted open is read again on start.
  entries.set(QA.pool.creator, { made: 4, withdrawn: 3, open: 1, readAt: clock.t });
  creators.oldRule = (w) => w === QA.pool.creator;
  assert.equal(tracker.enqueueUnreadCreators(), 1);
  creators.oldRule = () => false;
  assert.equal(tracker.enqueueUnreadCreators(), 0);
  queued.length = 1;
  entries.set(QA.pool.creator, { made: 4, withdrawn: 3, open: 1, readAt: clock.t });
  clock.t = at('2026-12-06T08:40:00Z');
  tracker.creatorSweep();
  assert.equal(queued.length, 1);
  clock.t = at('2026-12-06T08:40:35Z');
  tracker.creatorSweep();
  clock.t = at('2026-12-06T08:41:35Z');
  tracker.creatorSweep(); // asked a minute ago
  assert.deepEqual(queued.slice(1), [[QA.pool.creator, at('2026-12-06T08:40:35Z')]]);
  entries.set(QA.pool.creator, { made: 4, withdrawn: 4, open: 0, readAt: at('2026-12-06T08:42:00Z') });
  clock.t = at('2026-12-06T08:55:00Z');
  tracker.creatorSweep(); // read after pull + 10 min: done
  assert.equal(queued.length, 2);
  tracker.creatorChanged(QA.pool.creator);
  assert.equal(store.get(QA.pool.pool).changedAt, clock.t);
  assert.equal(store.get(QXM.pool.pool).changedAt, QXM.pool.flaggedAt);
});

test('stop saves changed pools, creators.json and state.json and removes server.pid', async (t) => {
  const dir = folder(t);
  const atFlag = QA.lpSupplyBefore[sigOf(QA, '4nypN5gP')];
  seed(dir, [record(QA, { lpSupplyAtFlag: atFlag, lpSupplyNow: atFlag, lastSig: sigOf(QA, 'eCoRKSC5') })]);
  const clock = { t: at('2026-12-06T08:30:00Z') };
  const accounts = new Map([[QA.pool.lpMint, mintAcc(atFlag)], [QA.pool.solVault, vaultAcc(classify(QA, '4nypN5gP').solBefore)]]);
  const { rpc, calls } = fakeChain(clock, { histories: [QA], accounts });
  const app = createApp({ dataDir: dir, now: () => clock.t, rpc, rpcStats: () => ({}), cg: noCg, log: quiet, config, backfillOnStart: false });
  app.start({ timers: false });
  assert.equal(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8').trim(), String(process.pid));
  await app.creators.drainDone; // QA's creator, unread, queued on start; the first change is saved at once
  const creatorsFile = () => Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'creators.json'), 'utf8'))).sort();
  assert.deepEqual(creatorsFile(), [QA.pool.creator]);
  assert.deepEqual(calls.filter((c) => c.method === 'getProgramAccounts').map((c) => c.lane), ['bg']);
  await watchOnce(app.tracker);
  // A wallet outside the record, read for a check: kept in memory, not in creators.json.
  await app.creators.history(GPA.wallet, { lane: 'check' });
  assert.equal(onDisk(dir, QA.pool.pool).chain.solAt, QA.pool.flaggedAt);
  assert.deepEqual(creatorsFile(), [QA.pool.creator]);
  assert.equal(app.creators.get(GPA.wallet).made, 27);
  // Once it makes a record pool, its entry is saved (here by stop, within the minute between saves).
  app.store.save(record(ALM, { creator: GPA.wallet }));
  assert.equal(app.creators.enqueue(GPA.wallet), false); // read a moment ago: not read again
  const out = await app.stop();
  assert.deepEqual(out, { pools: 1, waited: 'done' });
  assert.equal(onDisk(dir, QA.pool.pool).chain.solAt, clock.t);
  assert.equal(onDisk(dir, QA.pool.pool).changedAt, clock.t); // the creator's first read
  assert.deepEqual(creatorsFile(), [QA.pool.creator, GPA.wallet].sort());
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).lastWatchAt, clock.t);
  assert.equal(fs.existsSync(path.join(dir, 'server.pid')), false);
});

test('start refuses a folder whose server.pid names another running process', (t) => {
  const dir = folder(t);
  fs.writeFileSync(path.join(dir, 'server.pid'), `${process.ppid}\n`); // the test runner: running
  const clock = { t: at('2026-12-06T08:30:00Z') };
  const app = createApp({ dataDir: dir, now: () => clock.t, rpc: fakeChain(clock).rpc, rpcStats: () => ({}), cg: noCg, log: quiet, config, backfillOnStart: false });
  assert.equal(runningServer(dir), process.ppid);
  assert.throws(() => app.start({ timers: false }), /already running/);
  assert.equal(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8').trim(), String(process.ppid));
  fs.writeFileSync(path.join(dir, 'server.pid'), 'not a pid\n');
  assert.equal(runningServer(dir), null);
});

test('jobs run on their own timers, never overlap themselves, and a failed run does not stop the next', async (t) => {
  const dir = folder(t);
  const atFlag = QA.lpSupplyBefore[sigOf(QA, '4nypN5gP')];
  seed(dir, [record(QA, { lpSupplyAtFlag: atFlag, lpSupplyNow: atFlag, lastSig: sigOf(QA, 'eCoRKSC5') })]);
  let open = 0;
  let most = 0;
  let reads = 0;
  const rpc = async (method) => {
    if (method !== 'getMultipleAccounts') throw new Error(`unexpected ${method}`);
    reads++;
    most = Math.max(most, ++open);
    await new Promise((r) => setTimeout(r, 40)); // longer than the 20 ms between watch runs
    open--;
    if (reads % 2) throw Object.assign(new Error('rpc getMultipleAccounts HTTP 429'), { status: 429 });
    return { value: [mintAcc(atFlag), vaultAcc(235.864048995)] };
  };
  const warned = [];
  const log = { ...quiet, warn: (...a) => warned.push(a.join(' ')) };
  const cg = { ...noCg, megafilter: async () => { throw new Error('megafilter HTTP 500'); } };
  const store = new Store(dir, { log });
  const tracker = new Tracker({ store, dataDir: dir, rpc, rpcStats: () => ({}), cg, log, backfillOnStart: false, config: { ...config, watchSeconds: 0.02, scanMinutes: 600, trackMinutes: 600 } });
  tracker.start();
  await new Promise((r) => setTimeout(r, 400));
  await tracker.stop();
  const after = reads;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(most, 1);
  assert.ok(after >= 5, `${after} watch reads`);
  assert.equal(reads, after); // nothing runs after stop
  assert.ok(tracker.problems.scan);
  assert.ok(warned.some((w) => w.startsWith('scan failed')));
  assert.equal(store.get(QA.pool.pool).chain.solNow, 235.864048995);
});

test('SOL points: one per 0.5% move or 60 s; past 1,500 the oldest half is thinned, keeping points next to a liquidity transaction', () => {
  const p = { sol: [], liq: [] };
  const T = at('2026-12-06T08:00:00Z');
  assert.equal(addSolPoint(p, T, 200), true);
  assert.equal(addSolPoint(p, T + 10 * S_, 200.5), false); // 0.25%
  assert.equal(addSolPoint(p, T + 20 * S_, 201), true); // 0.5%
  assert.equal(addSolPoint(p, T + 80 * S_, 201), true); // 60 s
  const points = Array.from({ length: 1501 }, (_, i) => [T + i * 60 * S_, 200]);
  const liq = [{ at: T + 101.5 * 60 * S_ }]; // between points 101 and 102
  const thin = thinSol(points, liq);
  assert.equal(thin[0], points[0]);
  assert.ok(thin.includes(points[101]) && thin.includes(points[102]));
  assert.ok(!thin.includes(points[1]) && !thin.includes(points[103]));
  assert.equal(thin.length, 1501 - 375 + 1); // 375 odd points in the oldest half, one kept
  assert.deepEqual(thin.slice(-751), points.slice(-751));
});

// A pool from saved check replies (test/fixtures/check): its pool account, [LP mint, vault] read, LP-mint
// signatures and transactions, and its pools/multi row.
function savedPool(name) {
  const multi = CG[`${name}_pool_multi`];
  const inc = new Map((multi.reply.included || []).map((i) => [i.id, i.attributes]));
  const row = poolRow(multi.reply.data[0], inc);
  const lpMint = RPC[`${name}_lp_sigs`].params[0];
  const history = { pool: { lpMint }, signatures: RPC[`${name}_lp_sigs`].result, txs: [RPC[`${name}_tx1`].result, RPC[`${name}_tx2`].result] };
  return { row, history, saved: [RPC[`${name}_pool_info`], RPC[`${name}_lp_vault`]], sentAt: sentAt(multi) };
}

test('a pool its creator withdrew before the flag is pulled and seen empty, not LP burned: the pull comes from its history (FLY)', async (t) => {
  // FLY: made 13:28:57, all its LP removed by its creator at 14:06:57; read at 14:31 (pool lp_supply 100, LP mint supply 0).
  const fly = savedPool('FLY');
  const clock = { t: fly.sentAt };
  const { rpc, calls } = fakeChain(clock, { histories: [fly.history], saved: fly.saved });
  const { tracker } = makeTracker(folder(t), clock, rpc);
  const p = await tracker.adopt(fly.row, ['test'], clock.t, false);
  assert.deepEqual([p.walletMade, p.lpBurned, p.seenEmpty, p.status], [true, false, true, 'pulled']);
  const remove = classifyLiquidityTx(fly.history.txs[0], { ...p.chain }, 248596057893021);
  assert.deepEqual(p.pull, {
    at: at('2026-12-06T14:06:57Z'), seenAt: null, sig: fly.history.signatures[0].signature, signers: remove.signers, feePayer: remove.feePayer,
    byCreator: true, solOut: remove.solOut, shape: 'withdraw', followUps: [], source: 'chain',
  });
  assert.equal(p.pull.solOut.toFixed(2), '851.95');
  assert.deepEqual(p.liq.map((e) => [e.kind, e.seenAt]), [['add', null], ['remove', null]]);
  assert.deepEqual([p.chain.historyFrom, p.chain.lastSig, p.chain.lpSupplyNow, p.chain.lpSupplyAtFlag], ['creation', fly.history.signatures[0].signature, 0, 0]);
  assert.ok(calls.every((c) => c.lane === 'bg'));
  assert.deepEqual(eventLines(tracker.dataDir).map((e) => e.type), ['flag']); // a pull before the flag was not seen live
});

test('withdrawn before the flag, with the history read failing: pulled with no time until track() reads it', async (t) => {
  const fly = savedPool('FLY');
  const clock = { t: fly.sentAt };
  const chain = fakeChain(clock, { histories: [fly.history], saved: fly.saved });
  let down = true;
  const rpc = async (method, params, opts) => {
    if (method === 'getTransaction' && down) throw Object.assign(new Error('rpc getTransaction HTTP 429'), { status: 429 });
    return chain.rpc(method, params, opts);
  };
  const dir = folder(t);
  const { store, tracker } = makeTracker(dir, clock, rpc);
  const p = await tracker.adopt(fly.row, ['test'], clock.t, false);
  assert.deepEqual([p.status, p.seenEmpty, p.lpBurned, p.pull.at, p.pull.seenAt, p.pull.source], ['pulled', true, false, null, null, 'v1']);
  down = false;
  clock.t += 5 * MIN;
  await tracker.track();
  const saved = onDisk(dir, fly.row.pool);
  assert.deepEqual([saved.status, saved.pull.at, saved.pull.byCreator, saved.pull.source, saved.changedAt], ['pulled', at('2026-12-06T14:06:57Z'), true, 'chain', clock.t]);
  const n = chain.calls.length;
  await tracker.track(); // read: not again
  assert.equal(chain.calls.filter((c) => c.method === 'getTransaction').length, chain.calls.slice(0, n).filter((c) => c.method === 'getTransaction').length);
  assert.equal(store.get(fly.row.pool).pull.source, 'chain');
});

test('a pull between the scan and the chain read is not taken for the pool at the flag: the watch rebuilds the history on bg and finds it (G20USA)', async (t) => {
  // G20USA: made 13:34:51, all its LP removed by its creator at 14:09:36. Here the scan flags it at 14:09:00
  // and its chain read comes at 14:33, after the pull.
  const g20 = savedPool('G20');
  const flaggedAt = at('2026-12-06T14:09:00Z');
  const clock = { t: flaggedAt };
  const { rpc, calls } = fakeChain(clock, { histories: [g20.history], saved: g20.saved });
  const dir = folder(t);
  const { store, tracker } = makeTracker(dir, clock, rpc);
  tracker.start({ timers: false });
  clock.t = g20.sentAt;
  const p = await tracker.adopt(g20.row, ['test'], flaggedAt, false);
  assert.deepEqual([p.lpBurned, p.seenEmpty, p.pull], [false, false, null]);
  assert.ok(['trading', 'quiet'].includes(p.status));
  assert.deepEqual([p.chain.lastSig, p.chain.lpSupplyNow, p.chain.lpSupplyAtFlag, p.chain.solAtFlag], [null, null, null, null]);

  clock.t += 10 * S_;
  const n = calls.length;
  await watchOnce(tracker);
  const after = store.get(g20.row.pool);
  assert.deepEqual([after.status, after.pull.sig, after.pull.at, after.pull.seenAt, after.pull.byCreator, after.pull.shape],
    ['pulled', g20.history.signatures[0].signature, at('2026-12-06T14:09:36Z'), clock.t, true, 'withdraw']);
  assert.deepEqual([after.chain.historyFrom, after.chain.lpSupplyAtFlag, after.chain.lpSupplyNow], ['creation', 14142135623630, 0]);
  // The 10 s read on the watch lane; the rebuild from creation on bg.
  assert.deepEqual(calls.slice(n).map((c) => [c.method, c.lane]), [
    ['getMultipleAccounts', 'watch'], ['getSignaturesForAddress', 'bg'], ['getTransaction', 'bg'], ['getTransaction', 'bg'],
  ]);
  assert.deepEqual(eventLines(dir).map((e) => e.type), ['flag', 'pull']);
});

test('junk on the LP mint: the watch read skips what it saw unchanged, reads at most 100 transactions at a time, and goes on from there', async (t) => {
  // Quantum AI with 150 transactions that list its LP mint and move nothing, between its creation and the pull.
  const add = QA.txs.find((x) => x.transaction.signatures[0] === sigOf(QA, 'eCoRKSC5'));
  const addSig = QA.signatures.find((s) => s.signature === add.transaction.signatures[0]);
  const junk = Array.from({ length: 150 }, (_, i) => {
    const tx = structuredClone(add);
    tx.transaction.signatures = [`JUNK${i + 1}`];
    tx.blockTime = addSig.blockTime + 60 + i;
    tx.meta.postTokenBalances = structuredClone(tx.meta.preTokenBalances);
    return tx;
  });
  const junkSigs = junk.map((tx, i) => ({ signature: `JUNK${i + 1}`, slot: addSig.slot + 1 + i, blockTime: tx.blockTime, err: null })).reverse();
  const spam = { ...QA, txs: [...QA.txs, ...junk], signatures: [...QA.signatures.filter((s) => s !== addSig), ...junkSigs, addSig] };
  const atFlag = QA.lpSupplyBefore[sigOf(QA, '4nypN5gP')];
  const pullRead = [1288409872663, 2.590876842];
  const run = async (steady) => {
    const dir = folder(t);
    seed(dir, [record(QA, { lpSupplyAtFlag: atFlag, lpSupplyNow: atFlag, lastSig: sigOf(QA, 'eCoRKSC5') })]);
    const clock = { t: at('2026-12-06T08:30:00Z') };
    const accounts = new Map([[QA.pool.lpMint, mintAcc(atFlag)], [QA.pool.solVault, vaultAcc(classify(QA, '4nypN5gP').solBefore)]]);
    const { rpc, calls, net } = fakeChain(clock, { histories: [spam], accounts });
    const { store, tracker } = makeTracker(dir, clock, rpc);
    tracker.start({ timers: false });
    if (steady) {
      net.slot = addSig.slot + 150; // the LP supply read unchanged after the junk
      await watchOnce(tracker);
    }
    const reads = [];
    for (const iso of ['2026-12-06T08:30:44Z', '2026-12-06T08:30:54Z']) {
      clock.t = at(iso);
      accounts.set(QA.pool.lpMint, mintAcc(pullRead[0]));
      accounts.set(QA.pool.solVault, vaultAcc(pullRead[1]));
      await watchOnce(tracker);
      const p = store.get(QA.pool.pool);
      reads.push([p.status, p.chain.lastSig.slice(0, 8), p.chain.otherTxs ?? 0]);
    }
    const txs = calls.filter((c) => c.method === 'getTransaction').map((c) => c.params[0]);
    return { reads, txs, stale: tracker.stale.get(QA.pool.pool) ?? 0 };
  };
  const quick = await run(true);
  assert.deepEqual(quick.txs, [sigOf(QA, '4nypN5gP')]);
  assert.deepEqual(quick.reads[0], ['pulled', '4nypN5gP', 0]);
  const slow = await run(false);
  assert.deepEqual(slow.reads, [['trading', 'JUNK100', 100], ['pulled', '4nypN5gP', 150]]);
  assert.equal(slow.txs.length, 151);
  assert.equal(new Set(slow.txs).size, 151); // each read once
  assert.equal(slow.stale, 0); // a read cut short is not a sign of a wrong supply
});

// The LP-burn cases (test/fixtures/lp/cases.json, read 12 Dec 00:38 UTC): the pool account, the [LP mint,
// vault] read and every LP-mint transaction, flagged with a pools/multi row borrowed from FLY.
const LPC = fixture('lp/cases.json');
function lpCase(name) {
  const [pool, x] = Object.entries(LPC.pools).find(([, v]) => v.case === name);
  const h = LPC.history[pool];
  const ctx = { slot: x.slot };
  const saved = [
    { method: 'getAccountInfo', params: [pool], result: { context: ctx, value: x.account } },
    { method: 'getMultipleAccounts', params: [[x.lpMint, x.solVault]], result: { context: ctx, value: [x.lpMintAccount, x.solVaultAccount] } },
  ];
  const row = { ...savedPool('FLY').row, pool, symbol: name };
  return { pool, row, saved, history: { pool: { lpMint: x.lpMint }, signatures: h.signatures, txs: h.txs }, readAt: at('2026-12-12T00:40:00Z') };
}

test('a sliver of LP burnt and the rest withdrawn before the flag (BKxP): pulled and seen empty, not LP burned', async (t) => {
  const c = lpCase('withdrawnAfterSliverBurn');
  const clock = { t: c.readAt };
  const { rpc, calls } = fakeChain(clock, { histories: [c.history], saved: c.saved });
  const { tracker } = makeTracker(folder(t), clock, rpc);
  const p = await tracker.adopt(c.row, ['test'], at('2026-12-11T06:40:00Z'), false);
  assert.deepEqual([p.walletMade, p.lpBurned, p.seenEmpty, p.status, p.chain.lpUnsettled], [true, false, true, 'pulled', undefined]);
  assert.deepEqual([p.pull.sig.slice(0, 6), p.pull.at, p.pull.solOut, p.pull.byCreator, p.pull.shape, p.pull.source], ['3TKNJb', at('2026-12-11T06:25:01Z'), 637.219494027, true, 'withdraw', 'chain']);
  assert.deepEqual(p.pull.followUps.map((f) => f.sig.slice(0, 6)), ['61JHeb']);
  assert.deepEqual(p.liq.map((e) => [e.kind, e.withdraw ?? null]), [['add', null], ['remove', false], ['remove', true], ['remove', true]]);
  assert.ok(calls.every((x) => x.lane === 'bg'));
});

test('all the LP burnt before the flag (8JVS): LP burned once its history from creation is read', async (t) => {
  const c = lpCase('allBurntWallet');
  const clock = { t: c.readAt };
  const { rpc } = fakeChain(clock, { histories: [c.history], saved: c.saved });
  const { tracker } = makeTracker(folder(t), clock, rpc);
  const p = await tracker.adopt(c.row, ['test'], at('2026-12-11T03:00:00Z'), false);
  assert.deepEqual([p.walletMade, p.lpBurned, p.pull, p.chain.lpUnsettled], [true, true, null, undefined]);
  assert.deepEqual(p.liq.map((e) => [e.kind, e.withdraw ?? null]), [['add', null], ['remove', false]]);
});

test('LP the creator passed on and another wallet withdrew before the flag: pulled, not signed by the creator (built from BKxP)', async (t) => {
  // BKxP's two withdraws re-signed by another wallet (built: the signer's key changed in both transactions).
  const c = lpCase('withdrawnAfterSliverBurn');
  const OTHER = '9rce4Cjij9oWqmgKYW151LtuF7CKbZzZKdbZ9zLUoHbi';
  const maker = 'bqkrRgBhbfHTqedaYbD7WvLVgVrvEjUi2QsBvpH9Tes';
  c.history.txs = c.history.txs.map((tx) => {
    if (!['3TKNJb', '61JHeb'].includes(tx.transaction.signatures[0].slice(0, 6))) return tx;
    const x = structuredClone(tx);
    for (const k of x.transaction.message.accountKeys) if (k.pubkey === maker) k.pubkey = OTHER;
    return x;
  });
  const clock = { t: c.readAt };
  const { rpc } = fakeChain(clock, { histories: [c.history], saved: c.saved });
  const { tracker } = makeTracker(folder(t), clock, rpc);
  const p = await tracker.adopt(c.row, ['test'], at('2026-12-11T06:40:00Z'), false);
  assert.deepEqual([p.status, p.seenEmpty, p.lpBurned, p.chain.lpUnsettled], ['pulled', true, false, undefined]);
  assert.deepEqual([p.pull.sig.slice(0, 6), p.pull.byCreator, p.pull.signers], ['3TKNJb', false, [OTHER]]);
});

test('a burnt pool whose history cannot be read stays out of the counts, not called LP burned, until track() reads it', async (t) => {
  const c = lpCase('withdrawnAfterSliverBurn');
  const clock = { t: c.readAt };
  const chain = fakeChain(clock, { histories: [c.history], saved: c.saved });
  let down = true;
  const rpc = async (method, params, opts) => {
    if (method === 'getTransaction' && down) throw Object.assign(new Error('rpc getTransaction HTTP 429'), { status: 429 });
    return chain.rpc(method, params, opts);
  };
  const dir = folder(t);
  const { store, tracker } = makeTracker(dir, clock, rpc);
  const p = await tracker.adopt(c.row, ['test'], at('2026-12-11T06:40:00Z'), false);
  assert.deepEqual([p.lpBurned, p.pull, p.chain.lpUnsettled], [false, null, { poolLp: 319_293, tries: 1 }]);
  assert.notEqual(p.status, 'pulled');
  // Out of the counts by its own reason; the skip list does not say lp_burned, which no read showed yet.
  assert.deepEqual([counted(p), notCountedReason({ ...p, seenEmpty: false })], [false, 'lpUnread']);
  assert.ok(!flagsPayload([{ ...p, status: 'trading' }], { now: clock.t, statusAll: true }).flags[0].reasons.includes('lp_burned'));
  clock.t += 5 * MIN;
  await tracker.track();
  assert.equal(store.get(c.pool).chain.lpUnsettled.tries, 2);
  down = false;
  clock.t += 5 * MIN;
  await tracker.track();
  const saved = onDisk(dir, c.pool);
  assert.deepEqual([saved.status, saved.seenEmpty, saved.lpBurned, saved.pull.sig.slice(0, 6), saved.changedAt, saved.chain.lpUnsettled], ['pulled', true, false, '3TKNJb', clock.t, undefined]);
  // Settled: track() reads it no more.
  const n = chain.calls.length;
  await tracker.track();
  assert.equal(chain.calls.slice(n).filter((x) => x.method === 'getTransaction').length, 0);
  // After 12 failed tries it is read once an hour, and stays out of the counts with its history not read.
  const q = store.get(c.pool);
  Object.assign(q, { status: 'trading', seenEmpty: false, lpBurned: false, pull: null });
  q.chain.lpUnsettled = { poolLp: 319_293, tries: 12, triedAt: clock.t };
  const m = chain.calls.length;
  clock.t += 5 * MIN;
  await tracker.track();
  assert.equal(chain.calls.slice(m).filter((x) => x.method === 'getTransaction').length, 0);
  assert.deepEqual([q.lpBurned, counted(q), notCountedReason(q)], [false, false, 'lpUnread']);
  clock.t += 56 * MIN;
  await tracker.track();
  assert.ok(chain.calls.slice(m).filter((x) => x.method === 'getTransaction').length > 0);
  assert.equal(store.get(c.pool).chain.lpUnsettled, undefined);
});

test('a burnt pool whose LP history keeps failing is read once a day after its waits, and no more after 3 days not followed', async (t) => {
  const HOUR = 60 * MIN;
  const c = lpCase('withdrawnAfterSliverBurn');
  const clock = { t: c.readAt };
  const chain = fakeChain(clock, { histories: [c.history], saved: c.saved });
  const rpc = async (method, params, opts) => {
    if (method === 'getTransaction') throw Object.assign(new Error('rpc getTransaction HTTP 429'), { status: 429 });
    return chain.rpc(method, params, opts);
  };
  const dir = folder(t);
  const logs = [];
  const { store, tracker } = makeTracker(dir, clock, rpc, { log: { ...quiet, info: (x) => logs.push(x) } });
  await tracker.adopt(c.row, ['test'], at('2026-12-11T06:40:00Z'), false);
  const p = store.get(c.pool);
  // Stopped 36 h ago; its 12 tries and the 1 h and 6 h waits are done.
  Object.assign(p, { status: 'stopped', stoppedAt: clock.t - 36 * HOUR });
  Object.assign(p.chain.lpUnsettled, { tries: 14, triedAt: clock.t });
  const reads = () => chain.calls.filter((x) => x.method === 'getSignaturesForAddress' && x.params[0] === p.chain.lpMint).length;
  const n = reads();
  clock.t += 23 * HOUR;
  await tracker.track();
  assert.equal(reads(), n);
  clock.t += HOUR;
  await tracker.track();
  assert.equal(reads(), n + 1);
  assert.deepEqual([p.chain.lpUnsettled.tries, p.chain.lpUnsettled.gaveUpAt], [15, undefined]); // not followed for 2.5 days
  clock.t += 24 * HOUR;
  await tracker.track();
  assert.equal(reads(), n + 2);
  assert.deepEqual([p.chain.lpUnsettled.tries, p.chain.lpUnsettled.gaveUpAt], [16, clock.t]);
  assert.deepEqual(logs.filter((x) => x.startsWith('LP history not read:')), [`LP history not read: ${p.symbol} ${p.pool} after 16 tries, not followed for 3 days; not read again, left out of the counts`]);
  // Given up: no more reads, kept on disk that way, and still out of the counts with no read that says withdrawn or burned.
  for (const later of [HOUR, 24 * HOUR, 30 * 24 * HOUR]) {
    clock.t += later;
    await tracker.track();
  }
  assert.equal(reads(), n + 2);
  tracker.flush();
  const saved = onDisk(dir, c.pool);
  assert.deepEqual([saved.chain.lpUnsettled.gaveUpAt, saved.lpBurned, saved.pull, saved.status, counted(saved), notCountedReason({ ...saved, seenEmpty: false })], [p.chain.lpUnsettled.gaveUpAt, false, null, 'stopped', false, 'lpUnread']);
});

test('the scan leaves out a row under the rule\'s reserve or volume minimum, whatever megafilter returned', async (t) => {
  const s = scanSetup(t);
  const low = structuredClone(CG.BG_pool_multi.reply);
  low.data[0].attributes.reserve_in_usd = '0.00188'; // as megafilter returned STRKMARKET's row
  s.tracker.cg = { ...s.tracker.cg, megafilter: async () => low };
  await s.tracker.scan();
  assert.equal(s.store.all().length, 0);
  assert.equal(s.tracker.lastScan.washPools, 0);
});

test('the backfill reads again 15 min after a pass with failed reads, up to 3 more passes', async (t) => {
  const almV1 = V1.find((p) => p.symbol === 'ALM');
  const dir = folder(t);
  seed(dir, [almV1]);
  const clock = { t: at('2026-12-06T12:30:00Z') };
  const chain = fakeChain(clock, { histories: [ALM] });
  let fails = 2;
  const rpc = async (method, params, opts) => {
    if (method === 'getSignaturesForAddress' && fails > 0) {
      fails--;
      throw Object.assign(new Error('rpc getSignaturesForAddress HTTP 429'), { status: 429 });
    }
    return chain.rpc(method, params, opts);
  };
  const { store, tracker } = makeTracker(dir, clock, rpc, { backfillRetryMs: 20 });
  t.after(() => tracker.stop());
  assert.equal(backfillTargets(store.all(), clock.t).length, 1);
  await tracker.runBackfill();
  assert.deepEqual([tracker.stats().backfill.pass, tracker.stats().backfill.failed, tracker.stats().backfill.nextAt], [1, 1, clock.t + 20]);
  // Two passes 20 ms apart; each spaces its requests 500 ms apart (2 a second).
  for (let i = 0; i < 400 && (tracker.stats().backfill.pass < 3 || tracker.stats().backfill.running); i++) await new Promise((r) => setTimeout(r, 10));
  const b = tracker.stats().backfill;
  assert.deepEqual([b.pass, b.read, b.failed, b.nextAt, b.pullsRead, b.byCreator, b.shapes], [3, 1, 0, null, 1, 1, { withdraw: 1 }]);
  assert.equal(onDisk(dir, almV1.pool).pull.source, 'chain');
});
