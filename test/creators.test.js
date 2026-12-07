import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Creators, creatorPoolsParams, creatorWithdrewBefore, decodeCreatorPools } from '../src/creators.js';
import { PUMP_AMM, b58decode, b58encode } from '../src/solana.js';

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
    const wallet = params[1].filters[1].memcmp.bytes;
    calls.push({ t: clock.now(), method, wallet, lane });
    return reply(wallet);
  };
  return { rpc, calls };
}

const make = (clock, rpc, over = {}) => new Creators({ rpc, now: clock.now, sleep: clock.sleep, log: quiet, ...over });

test('creatorPoolsParams asks PumpSwap for pool accounts by creator and only their lp_supply', () => {
  const [program, cfg] = creatorPoolsParams(DXX);
  assert.equal(program, PUMP_AMM);
  assert.equal(cfg.encoding, 'base64');
  assert.deepEqual(cfg.dataSlice, { offset: 203, length: 8 });
  assert.equal(cfg.filters[0].memcmp.offset, 0);
  assert.deepEqual([...b58decode(cfg.filters[0].memcmp.bytes)], [241, 154, 109, 4, 17, 177, 109, 188]);
  assert.deepEqual(cfg.filters[1].memcmp, { offset: 11, bytes: DXX });
  // The saved replies were made with these params.
  assert.deepEqual(creatorPoolsParams(DXX), GPA.params);
  assert.deepEqual(creatorPoolsParams(NONE), EMPTY.params);
});

test('decodeCreatorPools counts the pools in a saved reply and which are withdrawn', () => {
  const d = decodeCreatorPools(GPA.result);
  assert.equal(d.made, 27);
  assert.equal(d.withdrawn, 26);
  assert.equal(d.open, 1);
  assert.deepEqual(d.pools.filter((p) => p.lpSupply > 100), [{ pool: 'F15PfSfhrqqo6qyi3WbWdZNv5WmKy2NoMtaSoaaYSedh', lpSupply: 14142135623730 }]);
  // Every pull of this wallet in the record reads 100 here: only the locked units are left.
  const lp = new Map(d.pools.map((p) => [p.pool, p.lpSupply]));
  assert.equal(RECORD.pools.length, 8);
  for (const p of RECORD.pools) assert.equal(lp.get(p.pool), p.lpSupplyAfter, p.pool);
});

test('a wallet with no pools reads as made 0, and a reply that cannot be read throws', () => {
  assert.deepEqual(decodeCreatorPools(EMPTY.result), { made: 0, withdrawn: 0, open: 0, pools: [] });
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
  assert.deepEqual(await check, { made: 27, withdrawn: 26, open: 1, readAt: T0 });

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
  assert.deepEqual(first, { made: 27, withdrawn: 26, open: 1, readAt: T0 });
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
  assert.deepEqual(c.get(DXX), { made: 27, withdrawn: 26, open: 1, readAt: T0 });

  // A later read that shows no withdrawn pool decides from then on (before D3 the 24 h ran on).
  // withdrewBeforeUntil is still written, as data.
  const openOnly = GPA.result.filter((a) => Buffer.from(a.account.data[0], 'base64').readBigUInt64LE(0) > 100n);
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
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      [DXX]: { made: 27, withdrawn: 26, open: 1, readAt: T0, withdrewBeforeUntil: T0 + DAY },
    });

    const again = make(clock, rpc, { file, log });
    assert.deepEqual(await again.history(DXX, { lane: 'check' }), { made: 27, withdrawn: 26, open: 1, readAt: T0 });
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
  assert.deepEqual(c.get(NONE), { made: 0, withdrawn: 0, open: 0, readAt: T0 });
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
  assert.deepEqual(await c.history(DXX, { lane: 'check' }), { made: 27, withdrawn: 26, open: 1, readAt: T0 + 10_000 });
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
      [DXX]: { made: 18, withdrawn: 17, open: 1, readAt, withdrewBeforeUntil: readAt + DAY },
      [D9]: { made: 1, withdrawn: 0, open: 1, readAt: probe[D9].readAt, withdrewBeforeUntil: null },
    });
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
  const openOnly = GPA.result.filter((a) => Buffer.from(a.account.data[0], 'base64').readBigUInt64LE(0) > 100n);
  const rpc = async (method, params, o) => {
    opts.push(o);
    return ++reads === 3 ? openOnly : GPA.result;
  };
  const c = make(clock, rpc, { onChange: (wallet, e) => changes.push([wallet, e.made, e.withdrawn]) });
  await c.history(DXX, { lane: 'check' });
  await clock.advance(600_000);
  await c.history(DXX, { lane: 'check' }); // same counts: no change
  await clock.advance(600_000);
  await c.history(DXX, { lane: 'bg' });
  assert.deepEqual(opts, [{ lane: 'check', retries: 0 }, { lane: 'check', retries: 0 }, { lane: 'bg', retries: 0 }]);
  assert.deepEqual(changes, [[DXX, 27, 26], [DXX, 1, 0]]);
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
