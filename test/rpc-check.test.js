import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/deploy/${name}`, import.meta.url), 'utf8'));
const SCRIPT = new URL('../scripts/rpc-check.mjs', import.meta.url);
// The creator lookup's 168-byte slices of the 27 pools of DxxVv4eT (built from getMultipleAccounts reads, 12 Dec;
// its _source says why), as getProgramAccounts returns them. deploy/gpa-reply.json is a real reply of 6 Dec
// cut to the 8 bytes the lookup asked for then.
const GPA168 = JSON.parse(fs.readFileSync(new URL('./fixtures/creators/gpa-dxxvv4et.json', import.meta.url), 'utf8'));
// The same reply with the first pool's lp_supply set to 26,457,513,110,645 (built), so one of 27 reads open.
const GPA168_OPEN = (() => {
  const r = structuredClone(GPA168.result);
  const d = Buffer.from(r[0].account.data[0], 'base64');
  d.writeBigUInt64LE(26457513110645n, 203 - 43);
  r[0].account.data[0] = d.toString('base64');
  return r;
})();

// No test may reach the network: any fetch that is not a stub fails and is counted.
let outbound = 0;
globalThis.fetch = async () => {
  outbound++;
  throw new Error('no network in tests');
};
const rc = await import(SCRIPT);

const GPA = 'getProgramAccounts';
const GMA = 'getMultipleAccounts';

// Independent base58, to check the discriminator the script hard-codes.
function b58(bytes) {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  let s = '';
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  return s;
}

test('importing the script starts no run and reaches no network', () => {
  assert.equal(outbound, 0);
});

test('the script loads no .env file and never reads the Coingecko key', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(src, /config\.js|loadEnvFile|ENV_FILE|COINGECKO|['"`/]\.env/);
});

test('options: defaults, flags and bad values', () => {
  assert.deepEqual(rc.options([]), { minutes: 30, gpa: 20, gpaEvery: 3, every: 10, gap: 0 });
  assert.deepEqual(rc.options(['--minutes', '2', '--gpa', '5', '--gpa-every', '5', '--gap', '2']), { minutes: 2, gpa: 5, gpaEvery: 5, every: 10, gap: 2 });
  assert.deepEqual(rc.options(['--minutes=0.5', '--every=5']).minutes, 0.5);
  assert.throws(() => rc.options(['--minutes', '-1']), /--minutes/);
  assert.throws(() => rc.options(['--gpa', 'x']), /--gpa/);
  assert.throws(() => rc.options(['--every', '0']), /--every/);
  assert.throws(() => rc.options(['--every', '0.001']), /--every/);
  assert.throws(() => rc.options(['--key', 'x']));
});

test('getProgramAccounts params are the creator lookup call (src/creators.js), 168 bytes a pool from offset 43', async () => {
  const { creatorPoolsParams } = await import('../src/creators.js');
  const wallet = GPA168.wallet;
  const [program, cfg] = rc.gpaParams(wallet);
  assert.equal(program, 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
  assert.equal(cfg.encoding, 'base64');
  assert.deepEqual(cfg.dataSlice, { offset: 43, length: 168 });
  assert.deepEqual(cfg.filters, [
    { memcmp: { offset: 0, bytes: b58([241, 154, 109, 4, 17, 177, 109, 188]) } },
    { memcmp: { offset: 11, bytes: wallet } },
  ]);
  assert.deepEqual(rc.gpaParams(wallet), GPA168.params);
  assert.deepEqual(rc.gpaParams(wallet), creatorPoolsParams(wallet));
  assert.deepEqual(rc.gmaParams(['a', 'b']), [['a', 'b'], { encoding: 'jsonParsed', commitment: 'confirmed' }]);
});

test('reads lp_supply from 168-byte pool slices; a slice of another length is not read', () => {
  assert.deepEqual(rc.readGpa(GPA168.result), { pools: 27, withdrawn: 27 });
  assert.deepEqual(rc.readGpa(GPA168_OPEN), { pools: 27, withdrawn: 26 });
  // The real 6 Dec reply in the old 8-byte slice.
  assert.deepEqual(rc.readGpa(fixture('gpa-reply.json').reply.result), { pools: 0, withdrawn: 0 });
  assert.deepEqual(rc.readGpa(null), { pools: 0, withdrawn: 0 });
});

test('counts accounts and closed accounts in real getMultipleAccounts replies', () => {
  assert.deepEqual(rc.readGma(fixture('gma-reply.json').reply.result), { accounts: 4, closed: 0 });
  assert.deepEqual(rc.readGma(fixture('gma-closed-reply.json').reply.result), { accounts: 4, closed: 2 });
  assert.deepEqual(rc.readGma(undefined), { accounts: 0, closed: 0 });
});

test('targets: wallet creators newest first, followed pools only, fixed lists when empty', () => {
  const { pools } = fixture('pools-sample.json');
  const t = rc.targets(pools);
  assert.deepEqual(t.wallets, [
    '9rce4Cjij9oWqmgKYW151LtuF7CKbZzZKdbZ9zLUoHbi',
    'DxxVv4eTHyKDFFc5kPCXZBzKYTDWYAttfjTi5q6RL5qS',
    'AHe46iobjd3sJ5s7ew1FtvUEh7Nq3PW35gThGHSYJWaY',
  ]);
  const trading = pools.filter((p) => p.status === 'trading').sort((a, b) => b.flaggedAt - a.flaggedAt);
  assert.deepEqual(t.pairs, trading.map((p) => [p.chain.lpMint, p.chain.solVault]));
  assert.equal(t.walletsFrom, 'the record');
  assert.equal(t.pairsFrom, 'followed pools in the record');
  // A v2 record that says the pool was not made by a wallet gives no wallet.
  const v2 = rc.targets(pools.map((p) => (p.symbol === 'ACR' ? { ...p, walletMade: false } : p)));
  assert.ok(!v2.wallets.includes('AHe46iobjd3sJ5s7ew1FtvUEh7Nq3PW35gThGHSYJWaY'));
  const empty = rc.targets([]);
  assert.equal(empty.walletsFrom, 'the fixed list');
  assert.equal(empty.pairsFrom, 'pools in the fixed list');
  assert.ok(empty.wallets.length > 0 && empty.pairs.length > 0);
});

test('readRecord reads pool files and skips the rest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-check-'));
  try {
    const { pools } = fixture('pools-sample.json');
    for (const p of pools.slice(0, 2)) fs.writeFileSync(path.join(dir, `${p.pool}.json`), JSON.stringify(p));
    fs.writeFileSync(path.join(dir, 'half.json'), '{"pool":');
    fs.writeFileSync(path.join(dir, 'x.json.123.tmp'), '{}');
    assert.deepEqual(rc.readRecord(dir).map((p) => p.pool).sort(), pools.slice(0, 2).map((p) => p.pool).sort());
    assert.deepEqual(rc.readRecord(path.join(dir, 'missing')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plan for the local run: 1 request per 2 s at most, getProgramAccounts 5 s apart', () => {
  const o = rc.options(['--minutes', '2', '--gpa', '5', '--gpa-every', '5', '--gap', '2']);
  const pairs = rc.targets(fixture('pools-sample.json').pools).pairs;
  const calls = rc.plan(o, ['w1', 'w2'], pairs);
  const gpa = calls.filter((c) => c.method === GPA);
  assert.equal(gpa.length, 5);
  assert.equal(calls.filter((c) => c.method === GMA).length, 12);
  assert.deepEqual(gpa.map((c) => c.params[1].filters[1].memcmp.bytes), ['w1', 'w2', 'w1', 'w2', 'w1']);
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i].at - calls[i - 1].at >= 2000);
  for (let i = 1; i < gpa.length; i++) assert.ok(gpa[i].at - gpa[i - 1].at >= 5000);
  assert.deepEqual(calls.slice(0, 5).map((c) => [c.method, c.at]), [[GPA, 0], [GMA, 2000], [GPA, 5000], [GPA, 10000], [GMA, 12000]]);
  assert.equal(calls.at(-1).at, 110_000);
});

test('plan with the defaults: 20 lookups 3 s apart and a watch round of 100 keys a call', () => {
  const pairs = Array.from({ length: 60 }, (_, i) => [`lp${i}`, `vault${i}`]);
  const calls = rc.plan(rc.options([]), ['w'], pairs);
  const gpa = calls.filter((c) => c.method === GPA);
  const gma = calls.filter((c) => c.method === GMA);
  assert.deepEqual(gpa.map((c) => c.at), Array.from({ length: 20 }, (_, i) => i * 3000));
  assert.equal(gma.length, 180 * 2);
  assert.deepEqual(gma.slice(0, 2).map((c) => c.params[0].length), [100, 20]);
  assert.equal(gma.at(-1).at, 1_790_000);
});

test('classify: 200 with a result, 429, and everything else as other', () => {
  assert.deepEqual(rc.classify(200, { jsonrpc: '2.0', result: [] }), { code: '200' });
  assert.deepEqual(rc.classify(429, null), { code: '429' });
  assert.deepEqual(rc.classify(503, null), { code: 'other', reason: 'HTTP 503' });
  assert.deepEqual(rc.classify(200, { error: { code: -32005, message: 'slow down' } }), { code: 'other', reason: 'RPC error -32005: slow down' });
  assert.deepEqual(rc.classify(200, null), { code: 'other', reason: 'HTTP 200 without a result' });
  assert.deepEqual(rc.classify(200, 5), { code: 'other', reason: 'HTTP 200 without a result' });
});

test('summarize: counts per method; latency from replies with a result only', () => {
  const done = [10, 20, 30, 40].map((ms) => ({ method: GPA, code: '200', ms }));
  done.push({ method: GPA, code: '429', ms: 1 }, { method: GMA, code: 'other', reason: 'timeout', ms: 30000 });
  for (let i = 1; i <= 20; i++) done.push({ method: GMA, code: '200', ms: i });
  const r = rc.summarize(done);
  assert.deepEqual(r[GPA], { calls: 5, 200: 4, 429: 1, other: 0, median: 25, p95: 40 });
  assert.deepEqual(r[GMA], { calls: 21, 200: 20, 429: 0, other: 1, median: 11, p95: 19 });
});

test('redactor removes the parts of keyed URLs that hold the key', () => {
  const cases = [
    ['https://mainnet.helius-rpc.com/?api-key=abc123secret', 'abc123secret'],
    ['https://solana-mainnet.g.alchemy.com/v2/AbCdEf123456', 'AbCdEf123456'],
    ['https://user:passw0rd@rpc.example.com/x', 'passw0rd'],
  ];
  for (const [url, secret] of cases) {
    const out = rc.redactor(url)(`failed at ${url} with ${secret}`);
    assert.ok(!out.includes(secret), out);
  }
});

// One getMultipleAccounts round (fixed pools, no lookups) whose reply is `reply`; returns the printed lines.
async function runOnce(url, reply, status = 200) {
  const lines = [];
  await rc.run({ minutes: 0.1, gpa: 0, gpaEvery: 3, every: 10, gap: 0 }, {
    url, pools: [], dir: '/data/pools', print: (l) => lines.push(l), now: () => 0, sleep: async () => {},
    fetch: async () => new Response(JSON.stringify(reply), { status }),
  });
  return lines;
}

test('an RPC error that repeats a keyed URL prints no part of the key, whatever its length', async () => {
  const keys = ['PathKey7f3a9c2e5b', 'QueryToken4b8d1e6f0'];
  const url = `https://rpc.example.com/v2/${keys[0]}?api-key=${keys[1]}`;
  for (let pad = 0; pad <= 100; pad++) {
    const message = `${'x'.repeat(pad)} denied for ${url}`;
    const out = (await runOnce(url, { jsonrpc: '2.0', id: 1, error: { code: -32000, message } })).join('\n');
    for (const k of keys) {
      for (let i = 0; i + 6 <= k.length; i++) assert.ok(!out.includes(k.slice(i, i + 6)), `a ${message.length}-char error printed ${k.slice(i, i + 6)}`);
    }
  }
});

test('RPC error text cannot add lines or terminal codes to the output', async () => {
  const fake = 'getProgramAccounts      20    20     0     0         60      90';
  const lines = await runOnce('https://api.mainnet-beta.solana.com', { jsonrpc: '2.0', id: 1, error: { code: -32000, message: `busy\n${fake}\r\u001b[2K\u{202e}` } });
  for (const l of lines) assert.doesNotMatch(l, /[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}\u{202a}-\u{202e}\u{2066}-\u{2069}]/u, JSON.stringify(l));
  assert.ok(!lines.join('\n').split('\n').includes(fake));
});

test('a getProgramAccounts reply it cannot read is counted and does not leave the run hanging', async () => {
  const odd = { jsonrpc: '2.0', id: 1, result: [{ pubkey: 'x', account: { data: [12345, 'base64'] } }] };
  assert.deepEqual(rc.readGpa(odd.result), { pools: 0, withdrawn: 0 });
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timers();
  const done = await rc.run({ minutes: 0, gpa: 1, gpaEvery: 3, every: 10, gap: 0 }, {
    url: 'https://api.mainnet-beta.solana.com', pools: [], dir: '/data/pools', print: () => {}, now: () => 0, sleep: async () => {},
    fetch: async () => new Response(JSON.stringify(odd), { status: 200 }),
  });
  assert.deepEqual(done.map((s) => [s.method, s.code]), [[GPA, '200']]);
  assert.equal(process.listenerCount('SIGINT'), 0);
  assert.equal(timers(), before);
});

test('run: no network, host only, every outcome counted and printed', async () => {
  const url = 'https://rpc.example.com/v2/KEY-SECRET-123456?api-key=QUERY-SECRET-987';
  const gpaReply = { jsonrpc: '2.0', id: 6, result: GPA168_OPEN };
  const gmaReply = fixture('gma-reply.json').reply;
  const sent = [];
  const replies = {
    [GPA]: [() => [200, gpaReply], () => [429, { jsonrpc: '2.0', error: { code: 429, message: 'Too many requests' } }], () => [200, gpaReply]],
    [GMA]: [
      () => [200, gmaReply],
      () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); },
      () => [200, { jsonrpc: '2.0', error: { code: -32000, message: `denied for ${url}` } }],
    ],
  };
  const stub = async (to, init) => {
    const body = JSON.parse(init.body);
    sent.push({ to, method: init.method, body });
    const [status, reply] = replies[body.method][sent.filter((s) => s.body.method === body.method).length - 1]();
    return new Response(JSON.stringify(reply), { status });
  };
  const lines = [];
  let t = 1_796_570_000_000;
  const done = await rc.run({ minutes: 0.5, gpa: 3, gpaEvery: 5, every: 10, gap: 2 }, {
    url, pools: fixture('pools-sample.json').pools, dir: '/data/pools', fetch: stub, print: (l) => lines.push(l), now: () => (t += 5), sleep: async () => {},
  });
  assert.equal(outbound, 0);
  assert.equal(sent.length, 6);
  assert.ok(sent.every((s) => s.to === url && s.method === 'POST' && s.body.jsonrpc === '2.0'));
  const r = rc.summarize(done);
  assert.deepEqual([r[GPA].calls, r[GPA][200], r[GPA][429], r[GPA].other], [3, 2, 1, 0]);
  assert.deepEqual([r[GMA].calls, r[GMA][200], r[GMA][429], r[GMA].other], [3, 1, 0, 2]);
  const out = lines.join('\n');
  assert.match(lines[0], /^Solana RPC check against rpc\.example\.com, /);
  assert.equal(lines[2], 'getProgramAccounts: 3 calls at least 5 s apart, for 3 of the 3 wallets in the record.');
  assert.equal(lines[3], 'getMultipleAccounts: every 10 s for 0.5 min, [LP mint, SOL vault] of 3 followed pools in the record, 1 call a round.');
  assert.equal(process.listenerCount('SIGINT'), 0);
  assert.doesNotMatch(out, /KEY-SECRET|QUERY-SECRET/);
  assert.match(out, /network error ECONNRESET/);
  assert.match(out, /getProgramAccounts: 2 replies list 54 pools; 52 have lp_supply of 100 or less \(withdrawn\)\./);
  assert.match(out, /getMultipleAccounts: the last reply has 4 accounts, 0 of them closed\./);
});

// .dockerignore as Docker and flyctl apply it (moby/patternmatcher): the last rule that matches a path,
// or one of its folders, wins; '*' stays inside a folder and '**' crosses folders.
function dockerignore(text) {
  const rules = text.split('\n').filter((l) => !l.startsWith('#')).map((l) => l.trim()).filter(Boolean).map((line) => {
    const keep = line.startsWith('!');
    const p = path.posix.normalize(keep ? line.slice(1).trim() : line).replace(/^\/(?=.)|\/+$/g, '');
    let re = '';
    for (let i = 0; i < p.length; i++) {
      if (p[i] !== '*') re += p[i] === '?' ? '[^/]' : p[i].replace(/[.+()|{}$^\\]/, '\\$&');
      else if (p[i + 1] !== '*') re += '[^/]*';
      else {
        i += p[i + 2] === '/' ? 2 : 1;
        re += i + 1 < p.length ? '(.*/)?' : '.*';
      }
    }
    return { keep, re: new RegExp(`^${re}$`) };
  });
  return (file) => {
    const dirs = file.split('/').map((_, i, a) => a.slice(0, i + 1).join('/'));
    return rules.reduce((out, r) => (dirs.some((d) => r.re.test(d)) ? !r.keep : out), false);
  };
}

test('.dockerignore: the image gets the server files, never an env file, the record or the tests', () => {
  const ignored = dockerignore(fs.readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8'));
  const kept = ['package.json', 'LICENSE', 'docker-entrypoint.sh', 'src/server.js', 'public/index.html', 'scripts/rpc-check.mjs',
    'replay/record-2026-12-14.json.gz', 'studies/toll-2026-12-06.json'];
  for (const f of kept) assert.equal(ignored(f), false, `${f} is left out`);
  const out = ['.env', '.env.local', '.env.example', 'src/.env', 'public/.env.production', 'scripts/.envrc', 'scripts/keyed.env',
    'replay/fly.env', 'data/pools/x.json', 'data/usage.json', 'test/rpc-check.test.js', '.git/config', '.beads/issues.jsonl',
    '.claude/settings.local.json', 'src/node_modules/x/index.js', 'docs/board.png'];
  for (const f of out) assert.equal(ignored(f), true, `${f} goes into the image`);
});

test('Dockerfile: the build stops when the context is not the app folder or holds an env file or data/', () => {
  const lines = fs.readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8').split('\n');
  const guard = lines.find((l) => l.startsWith('RUN ') && l.includes('find .'));
  assert.ok(guard, 'no RUN line checks what COPY brought in');
  const copy = lines.findIndex((l) => l.startsWith('COPY . '));
  assert.ok(copy >= 0 && lines.indexOf(guard) > copy, 'the check must run after COPY . .');
  const app = ['package.json', 'src/server.js', 'public/index.html', 'scripts/rpc-check.mjs', 'replay/record.json.gz', 'studies/toll.json'];
  const cases = [
    [app, 0],
    [[...app, '.env'], 1],
    [[...app, 'src/.env.local'], 1],
    [[...app, 'scripts/keyed.env'], 1],
    [[...app, 'data/pools/x.json'], 1],
    [['.env', 'apps/tollbooth/package.json', 'apps/tollbooth/src/server.js', 'runs/x.json'], 1],
  ];
  for (const [files, failed] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-check-ctx-'));
    try {
      for (const f of files) {
        fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
        fs.writeFileSync(path.join(dir, f), '');
      }
      const r = spawnSync('/bin/sh', ['-c', guard.slice(4)], { cwd: dir, encoding: 'utf8' });
      assert.equal(r.status === 0 ? 0 : 1, failed, `${files.at(-1)}: exit ${r.status} ${r.stderr}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
