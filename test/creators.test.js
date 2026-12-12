import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Creators, creatorPoolsParams, creatorWithdrewBefore, decodeCreatorPools, decodeMintSupplies, mintSupplyParams } from '../src/creators.js';
import { PUMP_AMM, b58decode, b58encode, decodePool } from '../src/solana.js';

const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/creators/${name}`, import.meta.url), 'utf8'));
const GPA = fixture('gpa-dxxvv4et.json');
const EMPTY = fixture('gpa-empty.json');
const RECORD = fixture('record-dxxvv4et.json');
const DXX = GPA.wallet;
const NONE = EMPTY.wallet;
// Creators read by the design probe. Only the timing of their lookups matters here.
const QUEUE = [
  'JA4sutRBM3edxX5kX6ETkjT8A1DrZhf679Bfk8igdi9w',
  '31kHaSziG9LYBAgMjC3gnpTbudMSfpfh3pDBQHt5CWg2',
  'D9VrdH5hA2beXEpai9yADSw6QSFB4DxpyEB6MUEVGVUJ',
  '3niMV8vMNDppnSiBCLf8sJfWbMKGjwUcndF2NNRiEURv',
  'EhDpRM2ZWXgQNbDdna9vNvrSRuFesoWaJD8FpSZJ7dQ5',
  '6WgsT11H5W4VHfbLgnKLat71mZLHBauyWnobWphh9Hhz',
  'BuzCH4f7fLnvnNhaY5JV8ayGs7rcaZkGRRzY1mVn8S1P',
  'DLYzD52an5vQ3UVpPdekfgA9uA5ZNnnB3HDvbKzaST3C',
  'H9KE9q9tViKSKa9bi3ibea5GTRv4cjGzT8ccQHovvdt7',
];
const FMYH = 'FmYHv4LFP55r5M1Gv5nUPPT9jWP8Ur5Q6v4tn9uwNnhr';
// Every pool of DxxVv4eT reads lp_supply 100 in the saved reply: all 27 withdrawn.
const VIEW = { made: 27, withdrawn: 27, open: 0, burned: 0, unclear: 0, unclearPools: [] };
const EMPTY_VIEW = { made: 0, withdrawn: 0, open: 0, burned: 0, unclear: 0, unclearPools: [] };

// One pool per LP case (test/fixtures/lp/cases.json), cut to the slice creatorPoolsParams asks for, and
// the LP mint supplies, as getProgramAccounts and getMultipleAccounts return them.
const LP = JSON.parse(fs.readFileSync(new URL('./fixtures/lp/cases.json', import.meta.url), 'utf8'));
const CASE = Object.fromEntries(Object.entries(LP.pools).map(([pool, x]) => [x.case, pool]));
const gpaEntry = (pool) => {
  const d = Buffer.from(LP.pools[pool].account.data[0], 'base64');
  return { pubkey: pool, account: { data: [d.subarray(43, 211).toString('base64'), 'base64'] } };
};
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b.toString('base64'); };
const supplyOf = new Map(Object.values(LP.pools).map((x) => [x.lpMint, x.lpMintAccount.data.parsed.info.supply]));
const mintReply = (mints) => ({ context: { slot: 1 }, value: mints.map((m) => (supplyOf.has(m) ? { data: [u64(supplyOf.get(m)), 'base64'] } : null)) });
const lpMintOf = (pool) => LP.pools[pool].lpMint;
const poolOfMint = new Map(Object.entries(LP.pools).map(([pool, x]) => [x.lpMint, pool]));
// Signatures and transactions of the LP mints whose history was saved; any other LP mint has none to give.
function historyRpc(method, params) {
  if (method === 'getMultipleAccounts') return mintReply(params[0]);
  if (method === 'getSignaturesForAddress') return LP.history[poolOfMint.get(params[0])]?.signatures.slice(0, params[1].limit) ?? [];
  if (method === 'getTransaction') {
    for (const h of Object.values(LP.history)) {
      const tx = h.txs.find((t) => t.transaction.signatures[0] === params[0]);
      if (tx) return structuredClone(tx);
    }
    return null;
  }
  throw new Error(`unexpected ${method}`);
}

const T0 = Date.parse('2026-12-06T14:30:00Z');
const DAY = 86_400_000;
const LIMIT = { timeout: 5000 }; // a lookup stuck on the fake clock fails the test instead of hanging it
const quiet = { info() {}, warn() {}, error() {} };
const flush = () => new Promise((r) => setImmediate(r));
const http429 = () => Object.assign(new Error('rpc getProgramAccounts 429'), { status: 429 });
const replyFor = (wallet) => (wallet === DXX ? GPA.result : EMPTY.result);

// A clock that moves only when the test says so; sleep() resolves when the clock passes its time.
// early: sleep() ends that many ms early (never before 1 ms), as setTimeout can when read by Date.now().
function fakeClock({ early = 0 } = {}) {
  let t = T0;
  const timers = [];
  return {
    now: () => t,
    sleep: (ms) => new Promise((resolve) => {
      const d = Math.max(0, ms);
      timers.push({ at: t + Math.max(Math.min(d, 1), d - early), resolve });
    }),
    async advance(ms) {
      const end = t + ms;
      await flush();
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > end) break;
        const next = timers.shift();
        t = next.at;
        next.resolve();
        await flush();
      }
      t = end;
      await flush();
    },
  };
}

function fakeRpc(clock, reply = replyFor) {
  const calls = [];
  const rpc = async (method, params, { lane } = {}) => {
    if (method !== 'getProgramAccounts') {
      calls.push({ t: clock.now(), method, key: params[0], lane });
      return historyRpc(method, params);
    }
    const wallet = params[1].filters[1].memcmp.bytes;
    calls.push({ t: clock.now(), method, wallet, lane });
    return reply(wallet);
  };
  return { rpc, calls };
}

const make = (clock, rpc, over = {}) => new Creators({ rpc, now: clock.now, sleep: clock.sleep, log: quiet, ...over });

test('creatorPoolsParams asks PumpSwap for pool accounts by creator, from the base mint to lp_supply', () => {
  const [program, cfg] = creatorPoolsParams(DXX);
  assert.equal(program, PUMP_AMM);
  assert.equal(cfg.encoding, 'base64');
  assert.deepEqual(cfg.dataSlice, { offset: 43, length: 168 });
  assert.equal(cfg.filters[0].memcmp.offset, 0);
  assert.deepEqual([...b58decode(cfg.filters[0].memcmp.bytes)], [241, 154, 109, 4, 17, 177, 109, 188]);
  assert.deepEqual(cfg.filters[1].memcmp, { offset: 11, bytes: DXX });
  // The saved replies were made with these params.
  assert.deepEqual(creatorPoolsParams(DXX), GPA.params);
  assert.deepEqual(creatorPoolsParams(NONE), EMPTY.params);
});

test('decodeCreatorPools reads each pool\'s LP mint, SOL vault and lp_supply from a saved reply', () => {
  const pools = decodeCreatorPools(GPA.result);
  assert.equal(pools.length, 27);
  assert.ok(pools.every((p) => p.lpSupply === 100));
  // Every pull of this wallet in the record reads 100 here: only the locked units are left.
  const lp = new Map(pools.map((p) => [p.pool, p.lpSupply]));
  assert.equal(RECORD.pools.length, 8);
  for (const p of RECORD.pools) assert.equal(lp.get(p.pool), p.lpSupplyAfter, p.pool);
  // The same fields as the whole pool account gives.
  for (const pool of Object.keys(LP.pools)) {
    const full = decodePool(Buffer.from(LP.pools[pool].account.data[0], 'base64'));
    const [one] = decodeCreatorPools([gpaEntry(pool)]);
    assert.deepEqual(one, { pool, lpMint: full.lpMint, solVault: LP.pools[pool].solVault, lpSupply: full.lpSupply }, pool);
  }
});

test('LP mint supplies: 8 bytes at offset 36 of each mint, and a mint not read fails the read', () => {
  const mints = [lpMintOf(CASE.open), lpMintOf(CASE.withdrawnAfterSliverBurn)];
  assert.deepEqual(mintSupplyParams(mints), [mints, { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 36, length: 8 } }]);
  assert.deepEqual(decodeMintSupplies(mintReply(mints).value, mints), [30846923630040, 0]);
  assert.throws(() => decodeMintSupplies([null, null], mints), /not read/);
  assert.throws(() => decodeMintSupplies([], mints), /bad getMultipleAccounts reply/);
});

test('a wallet with no pools reads as made 0, and a reply that cannot be read throws', () => {
  assert.deepEqual(decodeCreatorPools(EMPTY.result), []);
  assert.throws(() => decodeCreatorPools(null), /bad getProgramAccounts reply/);
  const cut = { ...GPA.result[0], account: { data: [GPA.result[0].account.data[0].slice(0, 4), 'base64'] } };
  assert.throws(() => decodeCreatorPools([cut]), /bad pool slice/);
});

test('background lookups go one per 3 s, and a check does not wait behind them', LIMIT, async () => {
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock);
  const c = make(clock, rpc);
  for (const w of QUEUE) assert.equal(c.enqueue(w), true);
  assert.equal(c.stats().queued, 9);
  await flush();
  assert.equal(calls.length, 1);

  // A check now is not delayed by the 8 lookups still queued (24 s of them).
  const check = c.history(DXX, { lane: 'check' });
  await flush();
  assert.deepEqual(calls.at(-1), { t: T0, method: 'getProgramAccounts', wallet: DXX, lane: 'check' });
  assert.deepEqual(await check, { ...VIEW, readAt: T0 });

  // Nor a second later, while the next background lookup waits for its turn.
  await clock.advance(1000);
  const check2 = c.history(NONE, { lane: 'check' });
  await flush();
  assert.deepEqual(calls.at(-1), { t: T0 + 1000, method: 'getProgramAccounts', wallet: NONE, lane: 'check' });
  assert.equal((await check2).made, 0);

  // A direct background call takes its turn in the same line.
  const direct = c.history(FMYH, { lane: 'bg' });
  await clock.advance(60_000);
  await direct;
  const bg = calls.filter((x) => x.lane === 'bg');
  assert.deepEqual(bg.map((x) => x.t - T0), [0, 3000, 6000, 9000, 12000, 15000, 18000, 21000, 24000, 27000]);
  assert.deepEqual(bg.map((x) => x.wallet), [QUEUE[0], QUEUE[1], FMYH, ...QUEUE.slice(2)]);
  assert.deepEqual(c.stats(), { lookupsLastHour: 12, errors429LastHour: 0, queued: 0, cached: 12 });
});

test('on HTTP 429 a lookup retries 3 times with backoff, then answers null', LIMIT, async () => {
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock, () => { throw http429(); });
  const c = make(clock, rpc);
  const p = c.history(DXX, { lane: 'check' });
  await clock.advance(60_000);
  assert.equal(await p, null);
  assert.deepEqual(calls.map((x) => x.t - T0), [0, 2000, 6000, 14000]);
  assert.deepEqual(c.stats(), { lookupsLastHour: 4, errors429LastHour: 4, queued: 0, cached: 0 });
  await clock.advance(3_600_000);
  assert.deepEqual(c.stats(), { lookupsLastHour: 0, errors429LastHour: 0, queued: 0, cached: 0 });
});

test('a background retry after a 429 still waits for its 3 s turn; other errors are not retried', LIMIT, async () => {
  const clock = fakeClock();
  let n = 0;
  const { rpc, calls } = fakeRpc(clock, (w) => {
    if (++n === 1) throw http429();
    return replyFor(w);
  });
  const c = make(clock, rpc);
  const p = c.history(DXX, { lane: 'bg' });
  await clock.advance(60_000);
  assert.equal((await p).made, 27);
  assert.deepEqual(calls.map((x) => x.t - T0), [0, 3000]);

  const broken = fakeRpc(clock, () => { throw Object.assign(new Error('rpc getProgramAccounts 500'), { status: 500 }); });
  const c2 = make(clock, broken.rpc);
  assert.equal(await c2.history(DXX, { lane: 'check' }), null);
  assert.equal(broken.calls.length, 1);
  assert.equal(c2.stats().errors429LastHour, 0);
});

test('history answers from the cache for 10 min, then reads Solana again', LIMIT, async () => {
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock);
  const c = make(clock, rpc);
  const first = await c.history(DXX, { lane: 'check' });
  assert.deepEqual(first, { ...VIEW, readAt: T0 });
  await clock.advance(600_000 - 1);
  assert.deepEqual(await c.history(DXX, { lane: 'check' }), first);
  assert.deepEqual(await c.history(DXX, { lane: 'bg' }), first);
  assert.equal(calls.length, 1);
  await clock.advance(1);
  assert.deepEqual(await c.history(DXX, { lane: 'check' }), { ...first, readAt: T0 + 600_000 });
  assert.equal(calls.length, 2);

  // Two checks of one wallet at once share one call.
  const [a, b] = await Promise.all([c.history(NONE, { lane: 'check' }), c.history(NONE, { lane: 'check' })]);
  assert.deepEqual(a, b);
  assert.equal(calls.length, 3);
  assert.equal(await c.history('not a wallet', { lane: 'check' }), null);
  assert.equal(calls.length, 3);
});

test('the latest read decides whether the creator withdrew before, at any age, and a failed read keeps it (D3)', LIMIT, async () => {
  const clock = fakeClock();
  let fail = false;
  const { rpc } = fakeRpc(clock, (w) => {
    if (fail) throw http429();
    return replyFor(w);
  });
  const c = make(clock, rpc, { retries: 0 });
  assert.equal(c.withdrewBefore(DXX), false);
  await c.history(DXX, { lane: 'check' });
  await c.history(NONE, { lane: 'check' });
  assert.equal(c.withdrewBefore(DXX), true);
  assert.equal(c.withdrewBefore(NONE), false);

  fail = true;
  await clock.advance(3_600_000);
  assert.equal(await c.history(DXX, { lane: 'check' }), null);
  assert.equal(c.withdrewBefore(DXX), true);
  // Before D3 this ended 24 h after the read; now the last read counts at any age.
  await clock.advance(30 * DAY);
  assert.equal(c.withdrewBefore(DXX), true);
  assert.deepEqual(c.get(DXX), { ...VIEW, readAt: T0 });

  // A later read that shows no withdrawn pool decides from then on (before D3 the 24 h ran on).
  // withdrewBeforeUntil is still written, as data.
  const openOnly = [gpaEntry(CASE.open)]; // one pool with its LP in supply
  const clock2 = fakeClock();
  let reads = 0;
  const c2 = make(clock2, fakeRpc(clock2, () => (++reads === 1 ? GPA.result : openOnly)).rpc);
  await c2.history(DXX, { lane: 'check' });
  assert.equal(c2.withdrewBefore(DXX), true);
  await clock2.advance(600_000);
  assert.equal((await c2.history(DXX, { lane: 'check' })).withdrawn, 0);
  assert.equal(c2.withdrewBefore(DXX), false);
  assert.equal(c2.snapshot()[DXX].withdrewBeforeUntil, T0 + DAY);
});

test('creatorWithdrewBefore: a withdrawn pool other than this one, from the latest read (D3)', () => {
  const read = Object.fromEntries(fixture('../check/creators.json').wallets.map((w) => [w.wallet, w.history]));
  const one = read['6aMnSkHLSZoSY3XbFaPJDro9NjeZTo1mTHLuLK8s5cAi']; // made 1, withdrawn 1
  assert.equal(creatorWithdrewBefore(one), true);
  assert.equal(creatorWithdrewBefore(one, { poolWithdrawn: true }), false); // the one withdrawn is this pool
  const many = read[FMYH]; // made 559, withdrawn 558
  assert.equal(creatorWithdrewBefore(many, { poolWithdrawn: true }), true);
  assert.equal(creatorWithdrewBefore(read['9rce4Cjij9oWqmgKYW151LtuF7CKbZzZKdbZ9zLUoHbi']), false); // nothing withdrawn
  assert.equal(creatorWithdrewBefore(null), false);
  assert.equal(creatorWithdrewBefore(undefined, { poolWithdrawn: true }), false);
});

test('creators.json is saved with a rename, read back on start, and a corrupt file is survived', LIMIT, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-creators-'));
  try {
    const file = path.join(dir, 'creators.json');
    const clock = fakeClock();
    const { rpc, calls } = fakeRpc(clock);
    const warned = [];
    const log = { ...quiet, warn: (...a) => warned.push(a.join(' ')) };
    const c = make(clock, rpc, { file, log });
    await c.history(DXX, { lane: 'check' });
    assert.deepEqual(fs.readdirSync(dir), ['creators.json']);
    const first = JSON.parse(fs.readFileSync(file, 'utf8'));
    // The first 20 withdrawn pools are named (src/flags.js: is a flagged pool the only one?).
    assert.equal(first[DXX].withdrawnPools.length, 20);
    assert.deepEqual(first, {
      [DXX]: { ...VIEW, withdrawnPools: first[DXX].withdrawnPools, readAt: T0, withdrewBeforeUntil: T0 + DAY, lane: 'check', lpRule: 3 },
    });

    const again = make(clock, rpc, { file, log });
    assert.deepEqual(await again.history(DXX, { lane: 'check' }), { ...VIEW, readAt: T0 });
    assert.equal(again.withdrewBefore(DXX), true);
    assert.equal(calls.length, 1);
    assert.equal(warned.length, 0);

    // Entries that are not a wallet with counts are dropped.
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...saved, 'not a wallet': saved[DXX], [NONE]: { made: 'many' } }));
    assert.equal(make(clock, rpc, { file, log }).stats().cached, 1);

    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 30));
    const after = make(clock, rpc, { file, log });
    assert.equal(after.stats().cached, 0);
    assert.equal(warned.length, 1);
    await after.history(DXX, { lane: 'check' });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[DXX].made, 27);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('enqueue skips wallets already queued, fresh in the cache, or not addresses', LIMIT, async () => {
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock);
  const c = make(clock, rpc);
  await c.history(DXX, { lane: 'check' });
  assert.equal(c.enqueue(DXX), false);
  assert.equal(c.enqueue('not a wallet'), false);
  assert.equal(c.enqueue(NONE), true);
  assert.equal(c.enqueue(NONE), false);
  assert.equal(c.stats().queued, 1);
  await clock.advance(10_000);
  assert.equal(c.stats().queued, 0);
  assert.deepEqual(calls.map((x) => [x.wallet, x.lane]), [[DXX, 'check'], [NONE, 'bg']]);
  assert.deepEqual(c.get(NONE), { ...EMPTY_VIEW, readAt: T0 });
  // Once the entry is stale the wallet can be queued again.
  await clock.advance(600_000);
  assert.equal(c.enqueue(NONE), true);
});

test('background calls stay 3 s apart when a timer ends 1 ms early, as setTimeout can', LIMIT, async () => {
  const clock = fakeClock({ early: 1 });
  const { rpc, calls } = fakeRpc(clock);
  const c = make(clock, rpc);
  for (const w of QUEUE) c.enqueue(w);
  await clock.advance(60_000);
  assert.equal(calls.length, QUEUE.length);
  const gaps = calls.slice(1).map((x, i) => x.t - calls[i].t);
  assert.ok(gaps.every((g) => g >= 3000), `gaps ${gaps.join(', ')}`);
});

test('with a clock that does not move (replay freezes it) a background turn waits once, not forever', LIMIT, async () => {
  let sleeps = 0;
  const sleep = async () => {
    if (++sleeps > 5) throw new Error('still waiting after 5 sleeps');
  };
  const { rpc, calls } = fakeRpc({ now: () => T0 });
  const c = new Creators({ rpc, now: () => T0, sleep, log: quiet });
  assert.equal((await c.history(DXX)).made, 27);
  assert.equal((await c.history(NONE)).made, 0);
  assert.equal(sleeps, 1);
  assert.equal(calls.length, 2);
});

test('background lookups start at least 3 s apart when replies take different times, and the 10-min line says so', LIMIT, async () => {
  const clock = fakeClock();
  const lines = [];
  const log = { ...quiet, info: (...a) => lines.push({ t: clock.now(), text: a.join(' ') }) };
  let n = 0;
  const starts = [];
  const rpc = async (method, params) => {
    starts.push(clock.now());
    await clock.sleep(++n % 2 ? 400 : 50); // replies take 400 and 50 ms in turn
    return replyFor(params[1].filters[1].memcmp.bytes);
  };
  const c = make(clock, rpc, { log });
  for (const w of QUEUE) c.enqueue(w);
  await clock.advance(60_000);
  const gaps = starts.slice(1).map((t, i) => t - starts[i]);
  assert.equal(starts.length, QUEUE.length);
  assert.ok(gaps.every((g) => g >= 3000), `gaps ${gaps.join(', ')}`);
  // D3: no line per read; one summary line when the tracker asks (every 10 min).
  assert.equal(lines.length, 0);
  const s = c.logSummary();
  assert.deepEqual([s.reads, s.bg, s.check, s.http429, s.failed, s.minBgGapMs], [9, 9, 0, 0, 0, Math.min(...gaps)]);
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /^creator history 9 reads in 1 min bg 9 check 0 429s 0 failed 0 shortest bg gap 3\.05 s queued 0 cached 9$/);
  assert.equal(c.logSummary().reads, 0); // the next line counts from the last one
});

test('background calls run one at a time, so slow 429 replies cannot pile up, and checks still go straight through', LIMIT, async () => {
  const clock = fakeClock();
  const starts = [];
  let open = 0;
  let most = 0;
  // In a 429 storm the injected rpc retries by itself (1, 2 and 4 s) before it throws, so each call takes 7 s.
  const rpc = async (method, params, { lane } = {}) => {
    const wallet = params[1].filters[1].memcmp.bytes;
    if (lane === 'check') return replyFor(wallet);
    starts.push(clock.now());
    most = Math.max(most, ++open);
    try {
      await clock.sleep(7000);
      throw http429();
    } finally {
      open--;
    }
  };
  const c = make(clock, rpc);
  const storm = QUEUE.slice(0, 4).map((w) => c.history(w, { lane: 'bg' }));
  for (const w of QUEUE.slice(4)) c.enqueue(w);
  await clock.advance(10_000);
  assert.deepEqual(await c.history(DXX, { lane: 'check' }), { ...VIEW, readAt: T0 + 10_000 });
  await clock.advance(3_600_000);
  assert.deepEqual(await Promise.all(storm), [null, null, null, null]);
  assert.equal(c.stats().queued, 0);
  assert.equal(starts.length, QUEUE.length * 4);
  assert.equal(most, 1);
  const gaps = starts.slice(1).map((t, i) => t - starts[i]);
  assert.ok(gaps.every((g) => g >= 7000), `gaps ${gaps.join(', ')}`);
});

test('a 429 pauses the whole background lane for its backoff', LIMIT, async () => {
  const [A, B, C] = QUEUE;
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock, (w) => {
    if (w === A) throw http429();
    return replyFor(w);
  });
  const c = make(clock, rpc);
  const a = c.history(A, { lane: 'bg' });
  const b = c.history(B, { lane: 'bg' });
  await clock.advance(6500);
  const late = c.history(C, { lane: 'bg' }); // asked during A's 4 s backoff, which runs to 10 s
  await clock.advance(60_000);
  assert.equal(await a, null);
  assert.equal((await b).made, 0);
  assert.equal((await late).made, 0);
  assert.deepEqual(calls.map((x) => [x.wallet, x.t - T0]), [[A, 0], [B, 3000], [A, 6000], [C, 10_000], [A, 13_000], [A, 21_000]]);
});

test('an entry saved without withdrewBeforeUntil loads, and its last read counts at any age (D3)', LIMIT, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-creators-'));
  try {
    const file = path.join(dir, 'creators.json');
    fs.copyFileSync(new URL('./fixtures/creators/creators-probe.json', import.meta.url), file);
    const probe = fixture('creators-probe.json');
    const D9 = 'D9VrdH5hA2beXEpai9yADSw6QSFB4DxpyEB6MUEVGVUJ';
    const readAt = probe[DXX].readAt;
    let t = readAt + 3_600_000;
    const c = new Creators({ rpc: async () => { throw new Error('no call expected'); }, file, now: () => t, log: quiet });
    assert.equal(c.stats().cached, 2);
    assert.equal(c.withdrewBefore(DXX), true);
    assert.equal(c.withdrewBefore(D9), false);
    // Before D3 this ended 24 h after the read.
    t = readAt + DAY;
    assert.equal(c.withdrewBefore(DXX), true);
    // withdrewBeforeUntil is filled in as data, as one of ours would have it.
    assert.deepEqual(c.snapshot(), {
      [DXX]: { made: 18, withdrawn: 17, open: 1, burned: 0, unclear: 0, unclearPools: [], readAt, withdrewBeforeUntil: readAt + DAY },
      [D9]: { made: 1, withdrawn: 0, open: 1, burned: 0, unclear: 0, unclearPools: [], readAt: probe[D9].readAt, withdrewBeforeUntil: null },
    });
    // Read by the rule before lpstate.js, with a pool counted open: it may be withdrawn after an LP burn.
    assert.deepEqual([c.oldRule(DXX), c.oldRule(D9), c.oldRule(NONE)], [true, true, false]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a save that fails half way leaves the last creators.json whole, and an empty file is survived', LIMIT, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-creators-'));
  const write = fs.writeFileSync;
  try {
    const file = path.join(dir, 'creators.json');
    const clock = fakeClock();
    const { rpc } = fakeRpc(clock);
    const warned = [];
    const c = make(clock, rpc, { file, log: { ...quiet, warn: (...a) => warned.push(a.join(' ')) } });
    await c.history(DXX, { lane: 'check' });
    const saved = fs.readFileSync(file, 'utf8');
    // The disk fills up in the middle of the next save. Saves are batched (D3): a minute on, the next read saves.
    await clock.advance(60_000);
    fs.writeFileSync = (p, data, ...rest) => {
      write(p, String(data).slice(0, 20), ...rest);
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    };
    assert.equal((await c.history(NONE, { lane: 'check' })).made, 0);
    fs.writeFileSync = write;
    assert.equal(warned.length, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    assert.equal(make(clock, rpc, { file }).stats().cached, 1);
    // The change is kept and saved by the next flush.
    assert.equal(c.flush({ force: true }), true);
    assert.equal(make(clock, rpc, { file }).stats().cached, 2);

    // A crash can also leave an empty file.
    write(file, '');
    warned.length = 0;
    const empty = make(clock, rpc, { file, log: { ...quiet, warn: (...a) => warned.push(a.join(' ')) } });
    assert.equal(empty.stats().cached, 0);
    assert.equal(warned.length, 1);
    await empty.history(DXX, { lane: 'check' });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[DXX].made, 27);
  } finally {
    fs.writeFileSync = write;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('creators.json is written at most once a minute while reads change it, and in full on stop (D3)', LIMIT, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-creators-'));
  try {
    const file = path.join(dir, 'creators.json');
    const clock = fakeClock();
    const { rpc } = fakeRpc(clock);
    const c = make(clock, rpc, { file });
    const saved = () => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')));
    await c.history(DXX, { lane: 'check' }); // the first change is saved at once
    assert.deepEqual(saved(), [DXX]);
    await clock.advance(10_000);
    await c.history(NONE, { lane: 'check' });
    assert.deepEqual(saved(), [DXX]); // 10 s after the last save: kept for later
    assert.equal(c.flush(), false);
    await clock.advance(50_000);
    assert.equal(c.flush(), true); // the tracker flushes every minute
    assert.deepEqual(saved(), [DXX, NONE]);
    assert.equal(c.flush(), false); // nothing changed since
    await clock.advance(1000);
    await c.history(FMYH, { lane: 'check' });
    assert.equal(c.flush(), false);
    await c.stop();
    assert.equal(c.flush({ force: true }), true); // on stop
    assert.deepEqual(saved(), [DXX, NONE, FMYH]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the rpc is asked once per attempt (retries: 0), and onChange hears first reads and changed counts', LIMIT, async () => {
  const clock = fakeClock();
  const opts = [];
  const changes = [];
  let reads = 0;
  const openOnly = [gpaEntry(CASE.open)]; // one pool with its LP in supply: its LP mint is read too
  const rpc = async (method, params, o) => {
    opts.push(o);
    if (method !== 'getProgramAccounts') return historyRpc(method, params);
    return ++reads === 3 ? openOnly : GPA.result;
  };
  const c = make(clock, rpc, { onChange: (wallet, e) => changes.push([wallet, e.made, e.withdrawn]) });
  await c.history(DXX, { lane: 'check' });
  await clock.advance(600_000);
  await c.history(DXX, { lane: 'check' }); // same counts: no change
  await clock.advance(600_000);
  await c.history(DXX, { lane: 'bg' });
  assert.deepEqual(opts, [{ lane: 'check', retries: 0 }, { lane: 'check', retries: 0 }, { lane: 'bg', retries: 0 }, { lane: 'bg', retries: 0 }]);
  assert.deepEqual(changes, [[DXX, 27, 27], [DXX, 1, 0]]);
});

// A wallet made the 8 LP-case pools (BKxP's maker, so BKxP's withdraws are its own): the saved reply is
// built from their accounts, in the order of test/fixtures/lp/cases.json.
const BKXP_MAKER = decodePool(Buffer.from(LP.pools[CASE.withdrawnAfterSliverBurn].account.data[0], 'base64')).creator;
const casesReply = (wallet) => (wallet === BKXP_MAKER ? Object.keys(LP.pools).map(gpaEntry) : EMPTY.result);
const gpaLp = (pool) => decodePool(Buffer.from(LP.pools[pool].account.data[0], 'base64')).lpSupply;
const sigReads = (calls) => calls.filter((c) => c.method === 'getSignaturesForAddress').map((c) => LP.pools[poolOfMint.get(c.key)].case);

test('oldRule: an entry read before lpstate.js with pools counted open, until it is read again', LIMIT, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-creators-'));
  try {
    const file = path.join(dir, 'creators.json');
    const old = { [DXX]: { made: 27, withdrawn: 26, open: 1, readAt: T0 - DAY }, [FMYH]: { made: 3, withdrawn: 3, open: 0, readAt: T0 - DAY } };
    fs.writeFileSync(file, JSON.stringify(old));
    const clock = fakeClock();
    const { rpc } = fakeRpc(clock);
    const c = make(clock, rpc, { file });
    assert.deepEqual([c.oldRule(DXX), c.oldRule(FMYH)], [true, false]); // all withdrawn: nothing to read again
    await c.history(DXX, { lane: 'bg' });
    assert.equal(c.oldRule(DXX), false);
    c.flush({ force: true });
    assert.equal(make(clock, rpc, { file }).oldRule(DXX), false);
    // An entry of an earlier version of the rule (2: half the LP withdrawn was withdrawn) is read again
    // whatever it counted: its withdrawn and burned counts may differ now.
    fs.writeFileSync(file, JSON.stringify({ [FMYH]: { made: 3, withdrawn: 3, open: 0, burned: 0, unclear: 0, readAt: T0 - DAY, lpRule: 2 } }));
    assert.equal(make(clock, rpc, { file }).oldRule(FMYH), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lookup reads the LP mints of pools above 100 units and, in the background, the LP history of up to 3 burnt ones', LIMIT, async () => {
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock, casesReply);
  const c = make(clock, rpc);
  // On the check lane: one getMultipleAccounts for the 7 LP mints, no history. A burnt pool is unclear.
  const check = await c.history(BKXP_MAKER, { lane: 'check' });
  assert.deepEqual(calls.map((x) => [x.method, x.lane]), [['getProgramAccounts', 'check'], ['getMultipleAccounts', 'check']]);
  assert.deepEqual(check, {
    made: 8, withdrawn: 1, open: 3, burned: 0, unclear: 4,
    unclearPools: [CASE.withdrawnAfterSliverBurn, CASE.allBurntWallet, CASE.allBurntPumpEmptied, CASE.dustAllBurnt], readAt: T0,
  });
  // That read is not fresh for the background, which reads the LP history of the first 3: BKxP withdrawn,
  // 8JVS burned, 5ApA unclear (no signatures saved: an empty list is no history from creation). HpUf waits.
  const bg = await c.history(BKXP_MAKER, { lane: 'bg' });
  assert.deepEqual(bg, { made: 8, withdrawn: 2, open: 3, burned: 1, unclear: 2, unclearPools: [CASE.allBurntPumpEmptied, CASE.dustAllBurnt], readAt: T0 });
  assert.deepEqual(sigReads(calls), ['withdrawnAfterSliverBurn', 'allBurntWallet', 'allBurntPumpEmptied']);
  assert.ok(calls.slice(2).every((x) => x.lane === 'bg'));
  assert.equal(calls.filter((x) => x.method === 'getTransaction').length, 6); // 4 of BKxP, 2 of 8JVS
  // 10 min on: BKxP and 8JVS are known from that read, and 5ApA from its empty signature list (not asked again
  // for 6 h); HpUf gets its read.
  await clock.advance(600_000);
  const n = calls.length;
  const again = await c.history(BKXP_MAKER, { lane: 'bg' });
  assert.deepEqual([again.withdrawn, again.burned, again.unclear], [2, 1, 2]);
  assert.deepEqual(sigReads(calls.slice(n)), ['dustAllBurnt']);
  // A check reads no history, and uses what the background read.
  await clock.advance(600_000);
  const m = calls.length;
  assert.deepEqual((await c.history(BKXP_MAKER, { lane: 'check' })).unclearPools, [CASE.allBurntPumpEmptied, CASE.dustAllBurnt]);
  assert.deepEqual(calls.slice(m).map((x) => x.method), ['getProgramAccounts', 'getMultipleAccounts']);
});

test('after a restart, a check read keeps the pools the background found withdrawn or burned from their LP history', LIMIT, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-creators-'));
  try {
    const file = path.join(dir, 'creators.json');
    const clock = fakeClock();
    const { rpc, calls } = fakeRpc(clock, casesReply);
    // The background reads BKxP withdrawn and 8JVS burned from their history; the entry names both.
    const bg = await make(clock, rpc, { file }).history(BKXP_MAKER, { lane: 'bg' });
    assert.deepEqual([bg.withdrawn, bg.burned, bg.unclear], [2, 1, 2]);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))[BKXP_MAKER];
    assert.deepEqual([saved.withdrawnPools, saved.burnedPools], [[CASE.withdrawnNoBurn, CASE.withdrawnAfterSliverBurn], [CASE.allBurntWallet]]);
    // A restart (no history reads in memory), then a check 10 min on: no history read, the same counts.
    await clock.advance(600_000);
    const c = make(clock, rpc, { file });
    const n = calls.length;
    const check = await c.history(BKXP_MAKER, { lane: 'check' });
    assert.deepEqual(calls.slice(n).map((x) => x.method), ['getProgramAccounts', 'getMultipleAccounts']);
    assert.deepEqual(check, { ...bg, readAt: T0 + 600_000 });
    // BKxP still counts for the creator rule on the creator's other pools.
    assert.equal(c.withdrewBefore(BKXP_MAKER, { pool: CASE.withdrawnNoBurn }), true);
    // An entry read by an earlier rule names nothing the check takes: those pools are unclear.
    fs.writeFileSync(file, JSON.stringify({ [BKXP_MAKER]: { ...saved, lpRule: 2 } }));
    await clock.advance(600_000);
    const old = await make(clock, rpc, { file }).history(BKXP_MAKER, { lane: 'check' });
    assert.deepEqual([old.withdrawn, old.burned, old.unclear], [1, 0, 4]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the record settles a burnt pool without its history (known()); the new-pool log only puts one first to read (earlierLp())', LIMIT, async () => {
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock, casesReply);
  // The record has BKxP pulled and 8JVS burned; HpUf was first seen with 20x the lp_supply it has now. That
  // read does not know who withdrew: a wallet that deposited into a burnt pool and took it back out looks the
  // same. So HpUf stays unclear on the check lane, which reads no history.
  const known = (pool) => ({ [CASE.withdrawnAfterSliverBurn]: 'withdrawn', [CASE.allBurntWallet]: 'burned' })[pool] ?? null;
  const earlierLp = (pool) => (pool === CASE.dustAllBurnt ? 2_000_000_000 : null);
  const c = make(clock, rpc, { known, earlierLp });
  const r = await c.history(BKXP_MAKER, { lane: 'check' });
  assert.deepEqual([r.withdrawn, r.open, r.burned, r.unclear, r.unclearPools], [2, 3, 1, 2, [CASE.allBurntPumpEmptied, CASE.dustAllBurnt]]);
  assert.equal(calls.filter((x) => x.method === 'getSignaturesForAddress').length, 0);
  // The background reads HpUf's history first. publicnode no longer has it (no signatures saved): unclear.
  const bg = await c.history(BKXP_MAKER, { lane: 'bg' });
  assert.deepEqual(sigReads(calls), ['dustAllBurnt', 'allBurntPumpEmptied']);
  assert.deepEqual([bg.withdrawn, bg.unclear], [2, 2]);
});

test('an LP history the RPC no longer keeps (no signatures) leaves the pool unclear for 6 h without asking again', LIMIT, async () => {
  // 5ApA and HpUf: no signatures saved, as publicnode answers for pools from 7-9 Dec.
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock, casesReply);
  const c = make(clock, rpc);
  const counts = (r) => [r.withdrawn, r.burned, r.unclear];
  assert.deepEqual(counts(await c.history(BKXP_MAKER, { lane: 'bg' })), [2, 1, 2]);
  await clock.advance(600_000);
  assert.deepEqual(counts(await c.history(BKXP_MAKER, { lane: 'bg' })), [2, 1, 2]);
  assert.deepEqual(sigReads(calls), ['withdrawnAfterSliverBurn', 'allBurntWallet', 'allBurntPumpEmptied', 'dustAllBurnt']);
  assert.deepEqual(c.settled.get(CASE.allBurntPumpEmptied), { lpSupply: gpaLp(CASE.allBurntPumpEmptied), state: 'unclear', until: T0 + 6 * 3_600_000 });
  // Lookups in the next 6 h ask for neither again.
  for (let i = 0; i < 5; i++) {
    await clock.advance(3_000_000);
    assert.deepEqual(counts(await c.history(BKXP_MAKER, { lane: 'bg' })), [2, 1, 2]);
  }
  assert.equal(sigReads(calls).length, 4);
  // 6 h on, both are asked again (still nothing there: still unclear).
  await clock.advance(6 * 3_600_000);
  const n = calls.length;
  assert.deepEqual(counts(await c.history(BKXP_MAKER, { lane: 'bg' })), [2, 1, 2]);
  assert.deepEqual(sigReads(calls.slice(n)), ['allBurntPumpEmptied', 'dustAllBurnt']);
  // A pool whose lp_supply moved (a withdraw since) is asked again at once.
  c.settled.set(CASE.dustAllBurnt, { lpSupply: gpaLp(CASE.dustAllBurnt) + 1, state: 'unclear', until: clock.now() + 6 * 3_600_000 });
  await clock.advance(600_000);
  const m = calls.length;
  await c.history(BKXP_MAKER, { lane: 'bg' });
  assert.deepEqual(sigReads(calls.slice(m)), ['dustAllBurnt']);
});

test('a history read that fails leaves the pool unclear, and a mint read that fails fails the lookup', LIMIT, async () => {
  const clock = fakeClock();
  const warned = [];
  const log = { ...quiet, warn: (...a) => warned.push(a.join(' ')) };
  let failMints = false;
  const rpc = async (method, params) => {
    if (method === 'getProgramAccounts') return casesReply(params[1].filters[1].memcmp.bytes);
    if (method === 'getTransaction') throw new Error('rpc getTransaction HTTP 500');
    if (method === 'getMultipleAccounts' && failMints) return { value: params[0].map(() => null) };
    return historyRpc(method, params);
  };
  const c = make(clock, rpc, { log });
  const r = await c.history(BKXP_MAKER, { lane: 'bg' });
  assert.deepEqual([r.withdrawn, r.burned, r.unclear], [1, 0, 4]);
  assert.ok(warned.some((w) => w.startsWith('creator pool history failed')));
  await clock.advance(600_000);
  failMints = true;
  assert.equal(await c.history(BKXP_MAKER, { lane: 'bg' }), null);
  assert.ok(warned.some((w) => w.startsWith('creator history failed')));
  assert.equal(c.get(BKXP_MAKER).unclear, 4); // the last good read stays
});

test('stop() empties the queue and waits for the lookup in progress; enqueue is refused after it', LIMIT, async () => {
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock);
  const c = make(clock, rpc);
  for (const w of QUEUE.slice(0, 3)) c.enqueue(w);
  await flush();
  assert.equal(calls.length, 1);
  const stopped = c.stop();
  await clock.advance(60_000);
  await stopped;
  assert.equal(calls.length, 1);
  assert.equal(c.stats().queued, 0);
  assert.equal(c.enqueue(QUEUE[5]), false);
});

// Queue fillers: only the order of their lookups matters.
const filler = (n) => Array.from({ length: n }, (_, i) => b58encode(Buffer.alloc(32, i + 1)));

test('a new flag\'s creator is read before 100 wallets queued at start, then the queue goes on in order', LIMIT, async () => {
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock);
  const c = make(clock, rpc);
  const backlog = filler(100);
  for (const w of backlog) assert.equal(c.enqueue(w), true);
  await flush();
  assert.equal(c.enqueue(DXX, { first: true }), true);
  assert.equal(c.enqueue(DXX, { first: true }), false); // already first
  await clock.advance(9_000);
  const bg = calls.filter((x) => x.lane === 'bg').map((x) => x.wallet);
  // The lookup in progress and the next one, already waiting its 3 s turn, go first.
  assert.deepEqual(bg, [backlog[0], backlog[1], DXX, backlog[2]]);
  assert.equal(c.stats().queued, 97);
  // A wallet already queued and then flagged moves to the front.
  assert.equal(c.enqueue(backlog[50], { first: true }), true);
  await clock.advance(6_000);
  assert.deepEqual(calls.slice(-2).map((x) => x.wallet), [backlog[3], backlog[50]]);
  const stopped = c.stop();
  await clock.advance(3_000); // the lookup waiting its turn ends, and no other starts
  await stopped;
});

test('wallets outside the record, read for checks, stay in memory: not saved, the oldest dropped past the cap', LIMIT, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-creators-'));
  try {
    const file = path.join(dir, 'creators.json');
    const clock = fakeClock();
    const { rpc } = fakeRpc(clock);
    const record = new Set([DXX]);
    const c = make(clock, rpc, { file, keep: (w) => record.has(w), passingMax: 3 });
    const checked = filler(4);
    for (const w of [DXX, ...checked]) await c.history(w, { lane: 'check' });
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), [DXX]);
    assert.deepEqual([...c.entries().keys()], [DXX]);
    assert.equal(c.get(checked[0]), null); // dropped: the oldest of 4 past a cap of 3
    assert.equal(c.get(checked[3]).made, 0);
    // A checked wallet that makes a record pool is saved from then on.
    record.add(checked[3]);
    assert.equal(c.enqueue(checked[3]), false); // fresh: not read again
    c.flush({ force: true });
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), [DXX, checked[3]].sort());
    // On start, entries for wallets outside the record are not loaded.
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), [checked[1]]: { made: 0, withdrawn: 0, readAt: T0 } }));
    assert.deepEqual([...make(clock, rpc, { file, keep: (w) => record.has(w) }).entries().keys()].sort(), [DXX, checked[3]].sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checks that run late queue at most 50 wallets at a time', LIMIT, async () => {
  const clock = fakeClock();
  const { rpc } = fakeRpc(clock);
  const c = make(clock, rpc);
  const many = filler(60);
  const queued = many.map((w) => c.enqueue(w, { fromCheck: true }));
  assert.equal(queued.filter(Boolean).length, 50);
  assert.equal(c.enqueue(DXX), true); // the record's own lookups are not held by that cap
  await c.stop();
});

test('a withdraw that lands between the pool read and the LP mint read is no burn: the history from creation decides (built: BKxP lp_supply from before its pull)', LIMIT, async () => {
  // getProgramAccounts answered before BKxP's pull: lp_supply 100 + all the LP made. The LP mint read came
  // after it: 0. BKxP's whole history (create, burn 319,193 units, withdraw, withdraw the rest) adds up to
  // that mint supply, and its own lp_supply is 319,293: withdrawn, not burned.
  const pool = CASE.withdrawnAfterSliverBurn;
  const made = 776_752_657_914; // LP minted to the maker by the create transaction (tTMdzo)
  const stale = (() => {
    const e = gpaEntry(pool);
    const d = Buffer.from(e.account.data[0], 'base64');
    d.writeBigUInt64LE(BigInt(100 + made), 203 - 43);
    return { pubkey: pool, account: { data: [d.toString('base64'), 'base64'] } };
  })();
  const clock = fakeClock();
  const { rpc, calls } = fakeRpc(clock, (wallet) => (wallet === BKXP_MAKER ? [stale] : EMPTY.result));
  const c = make(clock, rpc);
  const r = await c.history(BKXP_MAKER, { lane: 'bg' });
  assert.deepEqual([r.made, r.withdrawn, r.burned, r.unclear], [1, 1, 0, 0]);
  assert.deepEqual(sigReads(calls), ['withdrawnAfterSliverBurn']);
  // Kept under the lp_supply the history counts, which the next read of the pool account gives.
  assert.deepEqual(c.settled.get(pool), { lpSupply: 319_293, state: 'withdrawn' });
  // A history that does not add up to the mint read (a transaction left out) decides nothing: unclear.
  const short = (method, params) => (method === 'getSignaturesForAddress' ? LP.history[pool].signatures.filter((s) => !s.signature.startsWith('5vvz3h')) : historyRpc(method, params));
  const d = make(clock, async (method, params) => (method === 'getProgramAccounts' ? [stale] : short(method, params)));
  assert.deepEqual(await d.history(BKXP_MAKER, { lane: 'bg' }).then((x) => [x.withdrawn, x.burned, x.unclear]), [0, 0, 1]);
});
