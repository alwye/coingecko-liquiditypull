import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHandler, clientIp, eventLog, SECURITY, SHARE_MARK, SHARE_IMAGE, shareTags, siteOrigin } from '../src/routes.js';
import { LINES, replayLine } from '../src/check.js';
import { RULE } from '../src/flags.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(here, '..');
// 17 recorded pools (test/fixtures/server/snapshot.json, built from other fixtures; its _source says how).
const SNAPSHOT = path.join(here, 'fixtures', 'server', 'snapshot.json');
const PROBE = pathToFileURL(path.join(here, 'fixtures', 'server', 'probe.mjs')).href;
const META = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8')).meta;
const ATTRIBUTION = { text: 'Powered by Coingecko API', url: 'https://www.coingecko.com/en/api/' };
const KUMA = '2dQNbQj7HnjEJNCRvMcF66iyTbmr6yU6MfofXmaBVrw2';
const G20 = '25ASAveCrGQGyLpzaGHD5dwzZhT3vkiqhv1CsqA4EfEB';
const BG_MINT = '41vBvTXYj6k4nUEZNWv6KEQiDo1J6GjJ2D6Yq3BiVYVR';
const DXX = 'DxxVv4eTHyKDFFc5kPCXZBzKYTDWYAttfjTi5q6RL5qS';
const OUTSIDE = 'FmYHv4LFP55r5M1Gv5nUPPT9jWP8Ur5Q6v4tn9uwNnhr'; // a wallet with no pool in the recording

// Any TCP connection that reaches this counts as an outbound call from the server.
const sink = { conns: 0, server: null, port: null };
const srv = { child: null, port: null, out: '' };

function request(port, p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, agent: false }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => {
        const raw = Buffer.concat(parts);
        const body = res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw;
        resolve({ status: res.statusCode, headers: res.headers, raw, text: body.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}
const get = (p, opts) => request(srv.port, p, opts);
const json = (r) => JSON.parse(r.text);

before(async () => {
  sink.server = net.createServer((c) => {
    sink.conns++;
    c.destroy();
  });
  await new Promise((r) => sink.server.listen(0, '127.0.0.1', r));
  sink.port = sink.server.address().port;
  const target = `http://127.0.0.1:${sink.port}`;
  // A clean environment: no key, the Coingecko and Solana URLs pointed at the sink, an ephemeral port.
  srv.child = spawn(process.execPath, ['--import', PROBE, 'src/server.js', '--replay', SNAPSHOT], {
    cwd: APP,
    env: { PORT: '0', HOST: '127.0.0.1', CHECKS_PER_IP: '4', SOLANA_RPC_URL: target, COINGECKO_API_BASE: `${target}/api/v3`, PROBE_TARGET: `127.0.0.1:${sink.port}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.child.stdout.on('data', (d) => { srv.out += d; });
  srv.child.stderr.on('data', (d) => { srv.out += d; });
  srv.port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${srv.out}`)), 10_000);
    const look = () => {
      const m = /Liquidity Pull on http:\/\/127\.0\.0\.1:(\d+) \(replay\)/.exec(srv.out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    };
    srv.child.stdout.on('data', look);
    srv.child.on('exit', (code) => reject(new Error(`server exited ${code}: ${srv.out}`)));
  });
});

after(async () => {
  if (srv.child && srv.child.exitCode === null) {
    const exited = new Promise((r) => srv.child.on('exit', r));
    srv.child.kill('SIGTERM');
    await exited;
  }
  await new Promise((r) => sink.server.close(r));
});

// The page shell as served: index.html with the share tags for that path, from the test's Host (127.0.0.1).
const shellFor = (shell, p, status = 200) => shell.replace(SHARE_MARK, shareTags({ origin: `http://127.0.0.1:${srv.port}`, pathname: new URL(p, 'http://x').pathname, status }));

test('replay: pages and static files come from public/ with the security headers', async () => {
  const shell = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
  assert.equal(shell.split(SHARE_MARK).length, 2, 'index.html has one share mark');
  for (const p of ['/', '/record', `/check/${KUMA}`, '/check/not-an-address', '/check', '/check/']) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers['content-type'], /^text\/html/);
    assert.equal(r.text, shellFor(shell, p));
    for (const [k, v] of Object.entries(SECURITY)) assert.equal(r.headers[k], v, `${p} ${k}`);
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  }
  const js = await get('/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /^text\/javascript/);
  assert.equal((await get('/style.css')).headers['content-type'], 'text/css; charset=utf-8');
  for (const p of ['/src/server.js', '/package.json', '/..%2fpackage.json', '/%2e%2e/package.json', '/public/index.html', '/favicon.ico']) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
    assert.deepEqual(json(r).attribution, ATTRIBUTION);
  }
  // A path outside the API that is no page gets the page shell with 404: app.js says 'No page here'.
  for (const p of ['/check/a/b', '/check//abc', '/nope', '/.env', '/CHECK/abc']) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
    assert.match(r.headers['content-type'], /^text\/html/, p);
    assert.equal(r.text, shellFor(shell, p, 404), p);
    for (const [k, v] of Object.entries(SECURITY)) assert.equal(r.headers[k], v, `${p} ${k}`);
  }
});

const meta = (html, name) => {
  const m = new RegExp(`<meta (?:property|name)="${name.replace(/[.:]/g, '\\$&')}" content="([^"]*)">`).exec(html);
  return m ? m[1] : null;
};

// With no PUBLIC_URL, the absolute URLs come from the request's Host. The share image is the app's own file,
// so the page's CSP img-src 'self' covers it.
test('replay: every page has share tags with absolute https URLs from the Host, and the share image is served', async () => {
  const host = { host: 'liquiditypull.example.com' };
  const cases = [
    ['/', 'Liquidity Pull', 200],
    ['/record', 'Track record · Liquidity Pull', 200],
    [`/check/${KUMA}`, `Check ${KUMA.slice(0, 4)}…${KUMA.slice(-4)} · Liquidity Pull`, 200],
    ['/check', 'Check · Liquidity Pull', 200],
    ['/nope', 'Not found · Liquidity Pull', 404],
  ];
  for (const [p, title, status] of cases) {
    const r = await get(p, { headers: host });
    assert.equal(r.status, status, p);
    assert.equal(meta(r.text, 'og:title'), title, p);
    assert.match(meta(r.text, 'og:description'), /^We watched 1,905 busy new Solana pools from 6 to 12 Dec 2026\..*Powered by Coingecko API\.$/, p);
    assert.equal(meta(r.text, 'og:url'), `https://liquiditypull.example.com${p}`, p);
    assert.equal(meta(r.text, 'og:image'), 'https://liquiditypull.example.com/og.png', p);
    assert.deepEqual([meta(r.text, 'og:image:width'), meta(r.text, 'og:image:height'), meta(r.text, 'og:image:type')], ['1200', '630', 'image/png'], p);
    assert.equal(meta(r.text, 'twitter:card'), 'summary_large_image', p);
  }
  // The query string stays out of og:url.
  assert.equal(meta((await get('/record?page=2', { headers: host })).text, 'og:url'), 'https://liquiditypull.example.com/record');
  // localhost and 127.0.0.1 are http.
  assert.equal(meta((await get('/', { headers: { host: 'localhost:3000' } })).text, 'og:image'), 'http://localhost:3000/og.png');

  const img = await get(SHARE_IMAGE.path);
  assert.equal(img.status, 200);
  assert.equal(img.headers['content-type'], 'image/png');
  assert.ok(img.raw.length < 300_000, `${img.raw.length} bytes`);
  assert.deepEqual([...img.raw.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual([img.raw.readUInt32BE(16), img.raw.readUInt32BE(20)], [1200, 630]); // the IHDR width and height
  for (const [k, v] of Object.entries(SECURITY)) assert.equal(img.headers[k], v, k);
  assert.match(SECURITY['content-security-policy'], /img-src 'self'/);
  const head = await get(SHARE_IMAGE.path, { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers['content-type'], head.raw.length], [200, 'image/png', 0]);
});

test('replay: a Host that is not a plain host name gives no absolute URL, and nothing of it reaches the page', async () => {
  for (const host of ['evil.example"><script>alert(1)</script>', 'a.example/path', 'user@a.example', 'a.example:99999', '[::1]:3000', 'a .example', '-a.example']) {
    const r = await get('/', { headers: { host } });
    assert.equal(r.status, 200, host);
    assert.equal(meta(r.text, 'og:url'), null, host);
    assert.equal(meta(r.text, 'og:image'), null, host);
    assert.equal(meta(r.text, 'og:title'), 'Liquidity Pull', host);
    assert.equal(meta(r.text, 'twitter:card'), 'summary_large_image', host);
    assert.ok(!r.text.includes('evil') && !r.text.includes('alert') && !r.text.includes('a.example'), host);
  }
});

test('siteOrigin: PUBLIC_URL first, else a plain Host (https, http for localhost and 127.0.0.1), else null', () => {
  assert.equal(siteOrigin('https://liquiditypull.example.com/', 'other.example'), 'https://liquiditypull.example.com');
  assert.equal(siteOrigin('https://liquiditypull.example.com/sub/page?x=1', null), 'https://liquiditypull.example.com');
  assert.equal(siteOrigin('http://127.0.0.1:3000', 'x.example'), 'http://127.0.0.1:3000');
  // A PUBLIC_URL that is not an http(s) URL is not used.
  assert.equal(siteOrigin('liquiditypull.example.com', 'x.example'), 'https://x.example');
  assert.equal(siteOrigin('ftp://liquiditypull.example.com', 'x.example'), 'https://x.example');
  assert.equal(siteOrigin('https://u:p@liquiditypull.example.com', null), null);
  assert.equal(siteOrigin('', 'LiquidityPull.Example.com:8443'), 'https://liquiditypull.example.com:8443');
  assert.equal(siteOrigin('', '127.0.0.1:3000'), 'http://127.0.0.1:3000');
  assert.equal(siteOrigin('', 'localhost'), 'http://localhost');
  assert.equal(siteOrigin('', '203.0.113.7'), 'https://203.0.113.7');
  for (const bad of [undefined, null, '', ' ', 'a.example/x', 'a.example:', 'a.example:123456', 'a.example:70000', '[::1]', 'a..example', 'a.example.', `${'a'.repeat(64)}.example`, 'a"b.example']) assert.equal(siteOrigin('', bad), null, String(bad));
});

test('shareTags: attribute values are escaped; with no origin there is no og:url and no image', () => {
  const tags = shareTags({ origin: 'https://liquiditypull.example.com', pathname: '/check/a"b<c>' });
  assert.doesNotMatch(tags, /og:url/); // a path with other characters stays out of og:url
  assert.match(tags, /og:image" content="https:\/\/liquiditypull\.example\.com\/og\.png"/);
  assert.equal(shareTags({ origin: null, pathname: '/' }).match(/https?:/g), null);
  assert.ok(SHARE_IMAGE.alt && !/["<>]/.test(SHARE_IMAGE.alt));
  assert.ok(fs.statSync(path.join(APP, 'public', 'og.png')).size < 300_000);
});

test('replay: a page path with a trailing slash is redirected to the path without it', async () => {
  for (const [from, to] of [['/record/', '/record'], [`/check/${KUMA}/`, `/check/${KUMA}`], ['/record//?page=2', '/record?page=2']]) {
    const r = await get(from);
    assert.equal(r.status, 308, from);
    assert.equal(r.headers.location, to, from);
    for (const [k, v] of Object.entries(SECURITY)) assert.equal(r.headers[k], v, `${from} ${k}`);
  }
  const head = await get('/record/', { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.location, head.raw.length], [308, '/record', 0]);
});

test('replay: every JSON answer carries the attribution, the mode and the recorded span; CORS on the skip list and the record', async () => {
  const routes = ['/api/board', '/api/record', '/api/record?page=2', `/api/pools/${KUMA}`, `/api/check?address=${G20}`, '/api/flags', '/api/flags?status=all', `/api/flags?since=${META.to}`, '/healthz'];
  for (const p of routes) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers['content-type'], 'application/json; charset=utf-8', p);
    assert.equal(r.headers['cache-control'], 'no-store', p);
    const body = json(r);
    assert.deepEqual(Object.keys(body).slice(0, 3), ['attribution', 'mode', 'replay'], p);
    assert.deepEqual(body.attribution, ATTRIBUTION, p);
    assert.equal(body.mode, 'replay', p);
    assert.deepEqual(body.replay, { from: META.from, to: META.to }, p);
    assert.equal(r.headers['access-control-allow-origin'], p.startsWith('/api/flags') || p.startsWith('/api/record') ? '*' : undefined, p);
  }
  const board = json(await get('/api/board'));
  assert.equal(board.now, META.to); // the clock stops at the end of the recording
  assert.ok(board.trading.length > 0 && board.trading.every((t) => t.status === 'trading' || t.status === 'quiet'));
  assert.ok(board.pulled.rows.length > 0 && board.pulled.rows.every((r) => r.time !== null && META.to - r.time <= 86_400_000));
  // Trading rows: at most 48 SOL points, and a next-30 cell that says why it is blank.
  for (const t of board.trading) {
    assert.ok(t.spark.length <= 48, t.pool);
    assert.deepEqual(Object.keys(t.next30).sort(), ['atRisk', 'rate', 'why'], t.pool);
    assert.equal(t.next30.rate === null, t.next30.why !== null, t.pool);
    if (!t.counted) assert.equal(t.next30.why, t.notCountedReason, t.pool);
  }
  // The last 24 h list has the pulls and the pools emptied by selling (Jesus, LP burned, emptied 8.8 h before the end).
  assert.equal(board.pulled.pulls + board.pulled.emptied, board.pulled.last24h);
  const jesus = board.pulled.rows.find((r) => r.kind === 'emptied');
  assert.deepEqual([jesus.symbol, jesus.shape, jesus.sig, jesus.signers, jesus.time], ['Jesus', 'sold out', null, null, 1796537306593]);
  assert.ok(board.pulled.rows.filter((r) => r.kind === 'pull').every((r) => r.shape !== 'sold out'));
  assert.ok(['mode', 'lastWatchAt', 'lastApiCallAt', 'solanaDelayed'].every((k) => k in board.status));
  const record = json(await get('/api/record'));
  assert.equal(record.record.counted.n + record.record.notCounted.seenEmpty.n + record.record.notCounted.lpBurned.n + record.record.notCounted.coldStart.n, 17);
  assert.deepEqual(record.watch, { since: null, gaps: [] });
  assert.equal(record.study.date !== undefined, true);
  assert.equal(record.pulls.total, record.pulls.pulls + record.pulls.emptied);
  // Pulls known only from v1's reading of the API's liquidity events (no signer read on Solana) are counted
  // on their own; every pull in this recording fits on the board's list and the record's first page.
  const apiOnly = (rows) => rows.filter((r) => r.kind === 'pull' && r.source === 'v1' && typeof r.byCreator !== 'boolean').length;
  assert.ok(board.pulled.last24h === board.pulled.rows.length && record.pulls.total === record.pulls.rows.length);
  assert.equal(board.pulled.apiOnly, apiOnly(board.pulled.rows));
  assert.equal(record.pulls.apiOnly, apiOnly(record.pulls.rows));
  assert.ok(record.pulls.apiOnly > 0 && record.pulls.apiOnly < record.pulls.pulls);
  const pool = json(await get(`/api/pools/${KUMA}`));
  assert.equal(pool.pool.status, 'pulled');
  assert.equal(pool.pool.pull.byCreator, true);
  assert.ok(pool.sol.length > 0);
  // That pool's events from the recording, oldest first.
  assert.deepEqual(pool.events.map((e) => e.type), ['flag', 'pull']);
  assert.equal(pool.events[1].sig, pool.pool.pull.sig);
  // Its creator entry was saved before burned and unclear were counted: 0, as /api/check gives them.
  assert.deepEqual([pool.creator.made, pool.creator.burned, pool.creator.unclear], [1, 0, 0]);
  const check = json(await get(`/api/check?address=${pool.creator.wallet}`));
  assert.deepEqual([check.wallet.burned, check.wallet.unclear], [0, 0]);
  const csv = await get('/api/record.csv');
  assert.equal(csv.status, 200);
  assert.equal(csv.headers['content-type'], 'text/csv; charset=utf-8');
  assert.equal(csv.headers['access-control-allow-origin'], '*');
  // Replay: the header and every row say the data is recorded, as the JSON bodies' mode does.
  assert.equal(csv.headers['x-attribution'], 'Powered by Coingecko API (https://www.coingecko.com/en/api/); replay of recorded data, not live');
  assert.ok(csv.text.trim().split('\n').slice(1).every((l) => l.endsWith('; pulls read on Solana; replay of recorded data, not live"')));
  assert.equal(csv.text.trim().split('\n').length, 18);
});

test('replay: /api/record takes a whole page number and refuses anything else', async () => {
  const one = json(await get('/api/record?page=1'));
  assert.equal(one.pulls.page, 1);
  assert.equal(json(await get('/api/record?page=0')).pulls.page, 1);
  assert.equal(json(await get('/api/record?page=999999')).pulls.page, one.pulls.pages);
  for (const p of ['/api/record?page=1.5', '/api/record?page=-1', '/api/record?page=abc', '/api/record?page=1e3', '/api/record?page=1234567']) {
    const r = await get(p);
    assert.equal(r.status, 400, p);
    assert.equal(json(r).error, 'page must be a whole number');
    assert.equal(r.headers['access-control-allow-origin'], '*');
  }
});

test('replay: /livez answers 200 while the process serves', async () => {
  const r = await get('/livez');
  assert.equal(r.status, 200);
  assert.deepEqual([json(r).ok, json(r).mode], [true, 'replay']);
});

test('replay: 404 with the attribution for a pool outside the record and for paths that climb out', async () => {
  for (const p of [`/api/pools/${OUTSIDE}`, '/api/pools/..%2f..%2fetc%2fpasswd', '/api/pools/%2e%2e%2f%2e%2e%2fetc%2fpasswd', '/..%2f..%2fetc%2fpasswd', '/api/nope']) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
    const body = json(r);
    assert.deepEqual([body.attribution, body.mode], [ATTRIBUTION, 'replay'], p);
    assert.doesNotMatch(r.text, /root:/);
  }
  // Outside the API the 404 is the page shell, never a file from disk ('/api/pools/../../etc/passwd' is '/etc/passwd').
  for (const p of ['/etc/passwd', '/../../etc/passwd', '/api/pools/../../etc/passwd', '/nope']) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
    assert.match(r.headers['content-type'], /^text\/html/, p);
    assert.doesNotMatch(r.text, /root:/);
  }
});

test('replay: the check answers recorded addresses only, says 400 for a bad one, and has no per-IP limit', async () => {
  // One check came before this test (the G20 pool above). CHECKS_PER_IP is 4, but it is a live limit: a
  // replay check reads nothing outside the process.
  const wallet = json(await get(`/api/check?address=${DXX}`));
  assert.equal(wallet.status, 'wallet');
  assert.equal(wallet.credits, 0);
  const mint = json(await get(`/api/check?address=${BG_MINT}`));
  assert.equal(mint.kind, 'mint');
  const outside = json(await get(`/api/check?address=${OUTSIDE}`));
  // The snapshot's 17 pools do not include the example pool, so the line offers none.
  assert.equal(outside.sentence, replayLine(17));
  assert.match(outside.sentence, /^Not in this replay\. It checks only the 17 pools in the recording, their tokens and their creators\. A live check of any address needs your own Coingecko API key: see Run it in the README\.$/);
  assert.equal(outside.example, null);
  for (const bad of ['', 'not-an-address', '0x1234']) {
    const r = await get(`/api/check?address=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 400);
    assert.deepEqual(json(r), { attribution: ATTRIBUTION, mode: 'replay', replay: { from: META.from, to: META.to }, error: LINES.badAddress });
  }
  // Checks 5 to 10 from this address within the minute: all answered.
  for (let i = 0; i < 6; i++) {
    const r = await get(`/api/check?address=${i % 2 ? KUMA : DXX}`);
    assert.equal(r.status, 200, `check ${i + 5}`);
    assert.equal(r.headers['retry-after'], undefined);
    const body = json(r);
    assert.equal(body.error, undefined);
    assert.equal(body.status, i % 2 ? 'pulled' : 'wallet');
  }
});

test('live: without a key the server stops with one log line, no stack trace, and no outbound call', () => {
  const target = `http://127.0.0.1:${sink.port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquiditypull-nokey-'));
  try {
    // No COINGECKO_API_KEY, and an env file that does not exist, so nothing can supply one.
    const r = spawnSync(process.execPath, ['src/server.js'], {
      cwd: APP, encoding: 'utf8', timeout: 10_000,
      env: { PORT: '0', HOST: '127.0.0.1', ENV_FILE: path.join(dataDir, 'no.env'), DATA_DIR: dataDir, SOLANA_RPC_URL: target, COINGECKO_API_BASE: `${target}/api/v3` },
    });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^\S+Z error COINGECKO_API_KEY is not set\. Copy \.env\.example to \.env and add your key\.\n$/);
    assert.deepEqual(fs.readdirSync(dataDir), []);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.equal(sink.conns, 0);
});

test('replay: a port in use stops the server with one log line that names another port, no stack trace', () => {
  const r = spawnSync(process.execPath, ['src/server.js', '--replay', SNAPSHOT], {
    cwd: APP, encoding: 'utf8', timeout: 10_000,
    env: { PORT: String(srv.port), HOST: '127.0.0.1', SOLANA_RPC_URL: `http://127.0.0.1:${sink.port}`, COINGECKO_API_BASE: `http://127.0.0.1:${sink.port}/api/v3` },
  });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr.replace(/^\S+Z error /, ''), `Port ${srv.port} is in use. Try another port: PORT=${srv.port + 1} npm run replay\n`);
  assert.match(r.stderr, /^\S+Z error Port/);
  assert.equal(sink.conns, 0);
});

// The port in use ends the run right after the settings are read, so the warning is all there is to see.
test('a PUBLIC_URL that is not an http(s) URL is named in one warning line, and not used', () => {
  const run = (publicUrl) => spawnSync(process.execPath, ['src/server.js', '--replay', SNAPSHOT], {
    cwd: APP, encoding: 'utf8', timeout: 10_000,
    env: { PORT: String(srv.port), HOST: '127.0.0.1', PUBLIC_URL: publicUrl, SOLANA_RPC_URL: `http://127.0.0.1:${sink.port}`, COINGECKO_API_BASE: `http://127.0.0.1:${sink.port}/api/v3` },
  });
  const bad = run('liquiditypull.example.com');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^\S+Z warn PUBLIC_URL is not an http\(s\) URL, so share links use each request's host\.\n\S+Z error Port/);
  const good = run('https://liquiditypull.example.com');
  assert.equal(good.status, 1);
  assert.doesNotMatch(good.stderr, /PUBLIC_URL/);
  assert.equal(sink.conns, 0);
});

test('replay: the skip list is gzipped when asked, polls with since, and refuses bad parameters', async () => {
  const gz = await get('/api/flags.txt', { headers: { 'accept-encoding': 'gzip, deflate' } });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(gz.headers.vary, 'accept-encoding');
  assert.equal(gz.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(gz.headers['access-control-allow-origin'], '*');
  const lines = gz.text.trim().split('\n');
  assert.match(lines[0], /^# Liquidity Pull: tokens of spotted pools still trading\. Replay of recorded data\. Not live\. Powered by Coingecko API/);
  assert.equal(lines[1], `# generated ${new Date(META.to).toISOString()}`);
  assert.ok(lines.slice(2).every((l) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(l)));
  const plain = await get('/api/flags.txt');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.text, gz.text);

  const all = await get('/api/flags?status=all', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(all.headers['content-encoding'], 'gzip');
  const flags = json(all);
  assert.equal(flags.generatedAt, META.to);
  assert.ok(flags.flags.length > 0);
  // A poll from a past answer's generatedAt returns the flags changed since, newest first.
  const mid = flags.flags[Math.floor(flags.flags.length / 2)].updatedAt;
  const since = json(await get(`/api/flags?status=all&since=${mid}`));
  assert.deepEqual(since.flags.map((f) => f.pool), flags.flags.filter((f) => f.updatedAt >= mid).map((f) => f.pool));
  for (const p of ['/api/flags?since=abc', '/api/flags?since=-5', '/api/flags?status=open', '/api/flags.txt?since=1.5']) {
    const r = await get(p);
    assert.equal(r.status, 400, p);
    assert.equal(r.headers['access-control-allow-origin'], '*');
  }
});

test('replay: GET and HEAD only', async () => {
  for (const [method, p] of [['POST', '/api/board'], ['PUT', '/api/flags'], ['DELETE', '/'], ['OPTIONS', '/api/flags'], ['PATCH', '/healthz']]) {
    const r = await get(p, { method });
    assert.equal(r.status, 405, `${method} ${p}`);
    assert.equal(r.headers.allow, 'GET, HEAD');
    assert.deepEqual(json(r).attribution, ATTRIBUTION);
  }
  const head = await get('/api/board', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.raw.length, 0);
  assert.ok(Number(head.headers['content-length']) > 0);
});

test('replay: /healthz answers 200, and nothing left the process', async () => {
  // The probe loaded into the server tried four ways out after the server started.
  for (let i = 0; i < 50 && !/probe \{/.test(srv.out); i++) await new Promise((r) => setTimeout(r, 100));
  const probe = JSON.parse(/probe (\{.*\})/.exec(srv.out)[1]);
  assert.deepEqual(probe, { fetch: 'replay: no network', http: 'replay: no network', net: 'replay: no network', socket: 'replay: no network' });
  const r = await get('/healthz');
  assert.equal(r.status, 200);
  const h = json(r);
  assert.equal(h.ok, true);
  assert.equal(h.pools, 17);
  assert.equal(h.blocked.attempts, 4);
  assert.deepEqual(h.unmigrated, []);
  assert.deepEqual(h.check, { day: '2026-12-06', credits: 0, cap: 500 });
  assert.equal(sink.conns, 0);
});

// Live-only answers, on the routes alone with stand-ins for the app.
async function liveServer(over = {}) {
  const now = Date.parse('2026-12-06T21:00:00Z');
  const ctx = {
    mode: 'live', replay: null, now: () => now, rule: RULE, publicDir: path.join(APP, 'public'),
    store: { all: () => [], get: () => null },
    creators: { snapshot: () => ({}) },
    checker: { creditsToday: () => ({ day: '2026-12-06', credits: 3, cap: 500 }), check: async () => ({ error: 'busy', message: LINES.busy }) },
    stats: () => ({ lastWatchAt: now - 30_000, lastScanAt: now - 60_000, rpc: null, problems: {} }),
    usage: () => ({ day: '2026-12-06', calls: 12, credits: 12, byEndpoint: { megafilter: 8, 'pools/multi': 4 }, checkCalls: 3 }),
    state: () => ({ watchSince: now - 3_600_000, gaps: [{ from: now - 600_000, to: now - 500_000, why: 'restart' }] }),
    ...over,
  };
  const server = http.createServer(createHandler(ctx));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)), now };
}

test('live: /healthz is 503 when the watch has not run for 2 minutes, and shows credits and gaps; /livez stays 200 for the Fly check', async () => {
  const fresh = await liveServer();
  try {
    const r = await request(fresh.port, '/healthz');
    assert.equal(r.status, 200);
    const h = json(r);
    assert.deepEqual([h.mode, h.replay, h.ok], ['live', undefined, true]);
    assert.deepEqual(h.coingecko.byEndpoint, { megafilter: 8, 'pools/multi': 4 });
    assert.deepEqual(h.check, { day: '2026-12-06', credits: 3, cap: 500 });
    assert.equal(h.gaps.length, 1);
  } finally {
    await fresh.close();
  }
  const stale = await liveServer({ stats: () => ({ lastWatchAt: Date.parse('2026-12-06T20:57:59Z') }) });
  try {
    const r = await request(stale.port, '/healthz');
    assert.equal(r.status, 503);
    assert.equal(json(r).ok, false);
    // Solana reads failing do not take the site down: the board, the skip list and the check still serve.
    const live = await request(stale.port, '/livez');
    assert.equal(live.status, 200);
    assert.deepEqual([json(live).ok, json(live).watchOk, json(live).mode], [true, false, 'live']);
  } finally {
    await stale.close();
  }
  const toml = fs.readFileSync(path.join(APP, 'fly.toml'), 'utf8');
  assert.match(toml, /path = '\/livez'/);
  assert.doesNotMatch(toml, /path = '\/healthz'/);
});

test('live: with PUBLIC_URL the share tags use it, whatever the Host', async () => {
  const s = await liveServer({ publicUrl: 'https://liquiditypull.example.com/' });
  try {
    const r = await request(s.port, '/record', { headers: { host: 'other.example' } });
    assert.equal(r.status, 200);
    assert.equal(meta(r.text, 'og:url'), 'https://liquiditypull.example.com/record');
    assert.equal(meta(r.text, 'og:image'), 'https://liquiditypull.example.com/og.png');
  } finally {
    await s.close();
  }
});

test('live: a busy check is 503, and the per-IP address is Fly-Client-IP only behind Fly', async () => {
  const s = await liveServer();
  try {
    const r = await request(s.port, `/api/check?address=${KUMA}`);
    assert.equal(r.status, 503);
    assert.equal(json(r).error, LINES.busy);
    assert.equal(r.headers['retry-after'], '5');
  } finally {
    await s.close();
  }
  const req = { headers: { 'fly-client-ip': '203.0.113.7' }, socket: { remoteAddress: '::ffff:10.0.0.1' } };
  assert.equal(clientIp(req, true), '203.0.113.7');
  assert.equal(clientIp(req, false), '::ffff:10.0.0.1');
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '10.0.0.2' } }, true), '10.0.0.2');
});

test('eventLog reads events.jsonl as it grows, waits for a line still being written, and starts over when the file shrinks', (t) => {
  // The real events.jsonl of test/fixtures/replay/datadir (each line has its own _source).
  const lines = fs.readFileSync(path.join(here, 'fixtures', 'replay', 'datadir', 'events.jsonl'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.jsonl');
  const ACR = '4qep2w5SvkuQ5kZZ5U5H6EahzDbQQ5PRyEYqsxv93SGP';
  const eventsOf = eventLog(file);
  assert.deepEqual(eventsOf(KUMA), []); // no file yet
  // Cut inside the UTF-8 bytes of the third line's symbol, as if that line were half written.
  const third = lines.indexOf('\n', lines.indexOf('\n') + 1) + 1;
  const cut = lines.indexOf(Buffer.from('クマ'), third) + 1;
  fs.writeFileSync(file, lines.subarray(0, cut));
  assert.deepEqual(eventsOf(KUMA).map((e) => e.type), ['flag']);
  assert.deepEqual(eventsOf(ACR).map((e) => e.type), ['flag']);
  fs.appendFileSync(file, lines.subarray(cut));
  const kuma = eventsOf(KUMA);
  assert.deepEqual(kuma.map((e) => e.type), ['flag', 'pull']);
  assert.equal(kuma[1].symbol, 'クマ');
  assert.equal(kuma[1].sig, '26GQ2hPvxabhrgzGR6dc9Yc9yXcoSDCZXdnt3use5i2DVSgv5XNvxBJLggokDFNq4dZ4qjCKX2c6cPD1xoFkCLdG');
  fs.writeFileSync(file, lines.subarray(0, lines.indexOf('\n') + 1));
  assert.deepEqual(eventsOf(KUMA).map((e) => e.type), ['flag']);
  assert.deepEqual(eventsOf(ACR), []);
});

test('live: the board, a pool page and the flags read the creators as they are, with no copy per request; a pool page shows its newest 200 liquidity transactions', async () => {
  const snap = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  const g20 = structuredClone(snap.pools.find((p) => p.pool === G20));
  // Scripted transfers: only their number and order matter here.
  g20.liq = Array.from({ length: 205 }, (_, i) => ({ sig: `T${i}`, at: g20.flaggedAt + i * 1000, kind: 'transfer', lpDelta: 0 }));
  const creators = new Map([[DXX, snap.creators[DXX]]]);
  const s = await liveServer({
    store: { all: () => [g20], get: (pool) => (pool === G20 ? g20 : null) },
    creators: { entries: () => creators, snapshot: () => { throw new Error('a copy of every creator'); }, get: (w) => creators.get(w) ?? null },
  });
  try {
    const page = await request(s.port, `/api/pools/${G20}`);
    assert.equal(page.status, 200);
    const body = json(page);
    assert.deepEqual([body.creator.made, body.creator.burned, body.creator.unclear], [27, 0, 0]);
    assert.deepEqual([body.liq.length, body.liq[0].sig, body.liq.at(-1).sig, body.liqTotal], [200, 'T5', 'T204', 205]);
    for (const p of ['/api/board', '/api/flags?status=all', '/api/flags.txt']) assert.equal((await request(s.port, p)).status, 200, p);
    assert.equal(json(await request(s.port, `/api/flags?since=${g20.flaggedAt}`)).flags[0].creatorPools, 27);
  } finally {
    await s.close();
  }
});

// fly.replay.toml: the replay host docs/METHOD.md describes. Same image as fly.toml, the replay command, and
// nothing a replay does not need: no volume, no key, no RPC.
test('fly.replay.toml runs the image in replay, with no volume or secrets, checked on /livez', () => {
  const toml = fs.readFileSync(path.join(APP, 'fly.replay.toml'), 'utf8');
  const lines = toml.split('\n').filter((l) => !l.trim().startsWith('#'));
  const body = lines.join('\n');
  assert.match(body, /\[processes\]\n\s+app = 'node src\/server\.js --replay'/);
  assert.match(body, /path = '\/livez'/);
  assert.doesNotMatch(body, /\[\[?mounts\]?\]|COINGECKO|SOLANA_RPC|DATA_DIR|\[build\]|image\s*=/);
  assert.match(body, /internal_port = 3000/);
  assert.match(body, /PORT = '3000'/);
});
