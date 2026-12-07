import test from 'node:test';
import assert from 'node:assert/strict';
import { createRpc, transaction } from '../src/solana.js';
import { redact, secretsFor } from '../src/log.js';

const T0 = Date.parse('2026-12-06T14:30:00Z');
const LIMIT = { timeout: 5000 };
const flush = () => new Promise((r) => setImmediate(r));

// A clock that moves only when the test says so; sleep() resolves when the clock passes its time.
function fakeClock() {
  let t = T0;
  const timers = [];
  return {
    now: () => t,
    sleep: (ms) => new Promise((resolve) => timers.push({ at: t + Math.max(0, ms), resolve })),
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

// A fetch that records each request's start time and method and answers with reply(method, n).
function fakeFetch(clock, reply = () => ({ result: null })) {
  const seen = [];
  const fetch = async (url, init) => {
    const { method } = JSON.parse(init.body);
    seen.push({ t: clock.now(), method, url });
    const out = await reply(method, seen.filter((s) => s.method === method).length);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...out }), { status: 200 });
  };
  return { fetch, seen };
}

const make = (clock, fetch, over = {}) => createRpc({ url: 'https://rpc.test/', fetch, now: clock.now, sleep: clock.sleep, random: () => 0, ...over });

test('each lane keeps its own pacing: watch and check 100 ms apart, bg 250 ms', LIMIT, async () => {
  const clock = fakeClock();
  const { fetch, seen } = fakeFetch(clock);
  const { rpc } = make(clock, fetch);
  const calls = [
    ...[1, 2, 3].map(() => rpc('getMultipleAccounts', [], { lane: 'watch' })),
    ...[1, 2, 3].map(() => rpc('getSignaturesForAddress', [], { lane: 'bg' })),
    ...[1, 2, 3, 4].map(() => rpc('getAccountInfo', [], { lane: 'check' })),
  ];
  await clock.advance(2000);
  await Promise.all(calls);
  const starts = (m) => seen.filter((s) => s.method === m).map((s) => s.t - T0);
  assert.deepEqual(starts('getMultipleAccounts'), [0, 100, 200]);
  assert.deepEqual(starts('getSignaturesForAddress'), [0, 250, 500]);
  assert.deepEqual(starts('getAccountInfo'), [0, 100, 200, 300]);
});

test('a slow bg call does not delay a watch call, and the next bg call waits for it', LIMIT, async () => {
  const clock = fakeClock();
  const { fetch, seen } = fakeFetch(clock, async (method) => {
    if (method === 'getProgramAccounts') await clock.sleep(5000);
    return { result: method };
  });
  const { rpc } = make(clock, fetch);
  const slow = rpc('getProgramAccounts', [], { lane: 'bg' });
  const next = rpc('getSignaturesForAddress', [], { lane: 'bg' });
  await clock.advance(50);
  const watched = [];
  const watch = rpc('getMultipleAccounts', [], { lane: 'watch' }).then((r) => watched.push([r, clock.now() - T0]));
  await clock.advance(100);
  assert.deepEqual(watched, [['getMultipleAccounts', 50]]);
  assert.equal(seen.some((s) => s.method === 'getSignaturesForAddress'), false); // bg: one in flight
  await clock.advance(5000);
  assert.equal(await slow, 'getProgramAccounts');
  assert.equal(await next, 'getSignaturesForAddress');
  await watch;
  assert.equal(seen.find((s) => s.method === 'getSignaturesForAddress').t - T0, 5000);
});

test('a call marked first goes ahead of the calls waiting in its lane', LIMIT, async () => {
  const clock = fakeClock();
  const { fetch, seen } = fakeFetch(clock);
  const { rpc } = make(clock, fetch);
  const calls = [
    rpc('getTransaction', ['a'], { lane: 'watch' }),
    rpc('getTransaction', ['b'], { lane: 'watch' }),
    rpc('getTransaction', ['c'], { lane: 'watch' }),
  ];
  calls.push(rpc('getMultipleAccounts', [], { lane: 'watch', first: true }));
  await clock.advance(1000);
  await Promise.all(calls);
  assert.deepEqual(seen.map((s) => [s.method, s.t - T0]), [['getTransaction', 0], ['getMultipleAccounts', 100], ['getTransaction', 200], ['getTransaction', 300]]);
});

test('HTTP 429 is retried after 1, 2 and 4 s; retries: 0 makes one request; errors carry .status', LIMIT, async () => {
  const clock = fakeClock();
  const { fetch, seen } = fakeFetch(clock, () => new Response('Too many requests', { status: 429 }));
  const { rpc, stats } = make(clock, fetch);
  const once = rpc('getProgramAccounts', [], { lane: 'bg', retries: 0 }).catch((e) => e);
  await clock.advance(100);
  const e1 = await once;
  assert.equal(e1.status, 429);
  assert.equal(seen.length, 1);

  const retried = rpc('getProgramAccounts', [], { lane: 'bg' }).catch((e) => e);
  await clock.advance(20_000);
  const e2 = await retried;
  assert.equal(e2.status, 429);
  assert.deepEqual(seen.slice(1).map((s) => s.t - seen[1].t), [0, 1000, 3000, 7000]);
  const bg = stats().lanes.bg;
  assert.deepEqual([bg.calls, bg.requests, bg.http429, bg.errors], [2, 5, 5, 2]);
  assert.deepEqual(bg.methods.getProgramAccounts, { calls: 2, requests: 5, http429: 5, errors: 2 });
  assert.equal(bg.lastErrorAt, seen.at(-1).t);
});

test('a call backing off after a 429 frees its lane: the 10 s watch read starts at once, and the call retries on time', LIMIT, async () => {
  const clock = fakeClock();
  const { fetch, seen } = fakeFetch(clock, (method, n) => (method === 'getTransaction' && n === 1 ? new Response('Too many requests', { status: 429 }) : { result: method }));
  const { rpc } = make(clock, fetch);
  const tx = rpc('getTransaction', ['sig'], { lane: 'watch' });
  await clock.advance(200); // the liquidity read is in its 1 s backoff
  const asked = clock.now();
  const read = rpc('getMultipleAccounts', [], { lane: 'watch', first: true });
  await clock.advance(3000);
  assert.equal(await read, 'getMultipleAccounts');
  assert.equal(await tx, 'getTransaction');
  const start = (m) => seen.filter((s) => s.method === m).map((s) => s.t - T0);
  assert.ok(start('getMultipleAccounts')[0] - (asked - T0) <= 200, `watch read started ${start('getMultipleAccounts')[0] - (asked - T0)} ms after it was asked`);
  assert.deepEqual(start('getTransaction'), [0, 1000]);
});

test('a keyed RPC URL: the user and password go in an Authorization header, and no secret part reaches stats() or an error', LIMIT, async () => {
  // Made-up credentials in the shapes RPC providers use, and a provider error that quotes the URL.
  const url = 'http://SECRETUSER-rpc:SECRETPASS-0042@rpc.test/rpc-SECRETPATH-7f3a9c?api-key=SECRETQUERY-55e1d2';
  const clock = fakeClock();
  const asked = [];
  const fetch = async (u, init) => {
    asked.push({ url: u, auth: init.headers.authorization });
    const { method } = JSON.parse(init.body);
    if (method === 'getBalance') throw new TypeError(`fetch failed for ${u}`);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32600, message: `Invalid request to ${u} (method ${method})` } }), { status: 200 });
  };
  const { rpc, stats } = make(clock, fetch, { url });
  const errors = [];
  for (const [method, lane] of [['getMultipleAccounts', 'watch'], ['getAccountInfo', 'check'], ['getBalance', 'bg']]) {
    const call = rpc(method, [], { lane, retries: 0 }).catch((e) => e);
    await clock.advance(100);
    errors.push(await call);
  }
  assert.deepEqual(asked.map((a) => a.url), Array(3).fill('http://rpc.test/rpc-SECRETPATH-7f3a9c?api-key=SECRETQUERY-55e1d2'));
  assert.deepEqual(asked.map((a) => a.auth), Array(3).fill(`Basic ${Buffer.from('SECRETUSER-rpc:SECRETPASS-0042').toString('base64')}`));
  const out = JSON.stringify([stats(), errors.map((e) => e.message)]);
  for (const part of ['SECRETUSER', 'SECRETPASS', 'SECRETPATH', 'SECRETQUERY']) assert.equal(out.includes(part), false, part);
  assert.equal(stats().lanes.watch.lastError, 'rpc getMultipleAccounts: Invalid request to http://rpc.test***?api-key=*** (method getMultipleAccounts)');
  assert.equal(errors[0].code, -32600);
  assert.equal(errors[2].network, true);
});

test('a JSON-RPC error is not retried and carries .code; 5xx and network errors are retried', LIMIT, async () => {
  const clock = fakeClock();
  let n = 0;
  const { fetch, seen } = fakeFetch(clock, (method) => {
    if (method === 'getTransaction') return { error: { code: -32015, message: 'Transaction version (1) is not supported by the requesting client' } };
    n++;
    if (n === 1) return new Response('bad gateway', { status: 502 });
    if (n === 2) throw new TypeError('fetch failed');
    return { result: 'ok' };
  });
  const { rpc, stats } = make(clock, fetch);
  const tx = rpc('getTransaction', ['sig'], { lane: 'watch' }).catch((e) => e);
  await clock.advance(100);
  const e = await tx;
  assert.equal(e.code, -32015);
  assert.equal(e.status, undefined);
  assert.equal(seen.filter((s) => s.method === 'getTransaction').length, 1);

  const ok = rpc('getBalance', [], { lane: 'check' });
  await clock.advance(10_000);
  assert.equal(await ok, 'ok');
  assert.deepEqual(stats().lanes.check.methods.getBalance, { calls: 1, requests: 3, http429: 0, errors: 0 });
  await assert.rejects(rpc('getBalance', [], { lane: 'nope' }), TypeError);
});

test('getTransaction allows version 1 transactions', async () => {
  const asked = [];
  await transaction('sig', { rpc: async (method, params, opts) => asked.push([method, params, opts]) });
  assert.deepEqual(asked, [['getTransaction', ['sig', { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }], { lane: 'bg' }]]);
});

test('a keyed Solana RPC URL is redacted from log lines: userinfo, path and query values', () => {
  // Made-up credentials in the shapes RPC providers use.
  const url = 'https://user1:p%40ss-word-2@rpc.example.test/v2/abcdef0123456789?api-key=k3y-not-real-777&cluster=mainnet';
  const list = secretsFor({ apiKey: 'cg-test-key-not-real', rpcUrl: url });
  const line = redact(`rpc failed: ${url} with cg-test-key-not-real; the password decoded: p@ss-word-2`, list);
  for (const part of ['user1', 'p%40ss-word-2', 'p@ss-word-2', 'abcdef0123456789', 'k3y-not-real-777', 'mainnet', 'cg-test-key-not-real']) {
    assert.equal(line.includes(part), false, part);
  }
  assert.ok(line.includes('rpc.example.test'));
  // The public endpoint has nothing to hide.
  assert.deepEqual(secretsFor({ rpcUrl: 'https://api.mainnet-beta.solana.com' }), []);
  assert.equal(redact(new Error('rpc getTransaction HTTP 429'), list), 'Error: rpc getTransaction HTTP 429');
});
