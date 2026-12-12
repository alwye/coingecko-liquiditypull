// Load check of the Solana RPC from this host, before the server depends on it.
//   node scripts/rpc-check.mjs [--minutes 30] [--gpa 20] [--gpa-every 3] [--every 10] [--gap 0]
// getProgramAccounts as the creator lookup makes it (src/creators.js creatorPoolsParams: 168 bytes a pool,
// from the base mint at offset 43 to lp_supply), for wallets that made pools in DATA_DIR/pools, one call
// every --gpa-every s. The lookup's LP-mint and LP-history reads that follow it are not probed.
// getMultipleAccounts as the chain watch makes it, [LP mint, SOL vault] of the followed pools, every
// --every s for --minutes. --gap: least seconds between any two requests.
// No retries. Prints status counts and latency per method, and only the host of SOLANA_RPC_URL:
// keyed URLs carry the key in the path or query.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
const PUMP_AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const POOL_DISC = 'hQrXeCntzbV'; // base58 of the Pool discriminator [241, 154, 109, 4, 17, 177, 109, 188]
// The pool account from the base mint (offset 43) to lp_supply (u64 at offset 203), as src/creators.js asks.
const SLICE = { offset: 43, length: 168 };
const LP_SUPPLY_AT = 203 - SLICE.offset;
const GPA = 'getProgramAccounts';
const GMA = 'getMultipleAccounts';
const FOLLOWED = new Set(['trading', 'quiet']);
const TIMEOUT_MS = 30_000;
// Stand-ins when DATA_DIR has none: pool creators and [LP mint, SOL vault] pairs from the 6 Dec 2026 record.
const FIXED_WALLETS = [
  'DxxVv4eTHyKDFFc5kPCXZBzKYTDWYAttfjTi5q6RL5qS',
  'DLYzD52an5vQ3UVpPdekfgA9uA5ZNnnB3HDvbKzaST3C',
  'BuzCH4f7fLnvnNhaY5JV8ayGs7rcaZkGRRzY1mVn8S1P',
  'H9KE9q9tViKSKa9bi3ibea5GTRv4cjGzT8ccQHovvdt7',
  'nvrKcRZhCSLq1JeAZcNPTpSbPUPBGkvbtMmH5qMMcUL',
];
const FIXED_PAIRS = [
  ['AkPxMjzj7o5AQMrxvKiw2NA1ZZYYtAXXW6TpfyDNR7jC', '4UNYY41F4UGQYwEZA6K5B4LEwoXJVyu2eENYxT2t5kqW'],
  ['59eeNhcULeJYx8ZyFCCADVGhCiZkE4RudaiYoJku3xQA', '3EF3W7JxzVUz8w4GFrzPTz5wZLtQ55zt7E5rumx1eAqd'],
];

const isKey = (s) => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const wait = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const clock = (ms) => new Date(ms).toISOString().slice(11, 19);

export function options(argv) {
  const defaults = { minutes: 30, gpa: 20, 'gpa-every': 3, every: 10, gap: 0 };
  const spec = Object.fromEntries(Object.keys(defaults).map((k) => [k, { type: 'string' }]));
  const { values } = parseArgs({ args: argv, options: spec });
  const o = {};
  for (const [k, d] of Object.entries(defaults)) {
    o[k] = values[k] === undefined ? d : Number(values[k]);
    if (!Number.isFinite(o[k]) || o[k] < 0) throw new Error(`--${k} takes a number of 0 or more`);
  }
  if (o.every < 1) throw new Error('--every takes 1 s or more');
  return { minutes: o.minutes, gpa: Math.floor(o.gpa), gpaEvery: o['gpa-every'], every: o.every, gap: o.gap };
}

export function readRecord(dir) {
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const pools = [];
  for (const f of files) {
    try {
      pools.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    } catch {
      // a file being written: skip it
    }
  }
  return pools;
}

// Wallets that made pools (newest flag first; a pump.fun pool's creator is not a wallet) and the
// [LP mint, SOL vault] pairs of followed pools. The fixed lists stand in when the record has none.
export function targets(pools) {
  const newest = [...pools].sort((a, b) => (b.flaggedAt ?? 0) - (a.flaggedAt ?? 0));
  const made = newest.filter((p) => p.walletMade !== false && p.chain?.canonical !== true);
  const wallets = [...new Set(made.map((p) => p.chain?.creator).filter(isKey))];
  const pairs = newest.filter((p) => FOLLOWED.has(p.status)).map((p) => [p.chain?.lpMint, p.chain?.solVault]).filter((k) => k.every(isKey));
  return {
    wallets: wallets.length ? wallets : FIXED_WALLETS,
    walletsFrom: wallets.length ? 'the record' : 'the fixed list',
    pairs: pairs.length ? pairs : FIXED_PAIRS,
    pairsFrom: pairs.length ? 'followed pools in the record' : 'pools in the fixed list',
  };
}

export const gpaParams = (wallet) => [PUMP_AMM, {
  encoding: 'base64',
  commitment: 'confirmed',
  dataSlice: { ...SLICE },
  filters: [{ memcmp: { offset: 0, bytes: POOL_DISC } }, { memcmp: { offset: 11, bytes: wallet } }],
}];

export const gmaParams = (keys) => [keys, { encoding: 'jsonParsed', commitment: 'confirmed' }];

// Send times in ms from the start. getProgramAccounts calls at least gpaEvery apart; a round of
// getMultipleAccounts (one call per 100 keys) every `every` for `minutes`; any two calls at least `gap` apart.
export function plan(o, wallets, pairs) {
  const keys = pairs.flat();
  const calls = [];
  for (let i = 0; i < o.gpa && wallets.length; i++) {
    calls.push({ at: i * o.gpaEvery * 1000, method: GPA, params: gpaParams(wallets[i % wallets.length]) });
  }
  for (let t = 0; t < o.minutes * 60_000; t += o.every * 1000) {
    for (let i = 0; i < keys.length; i += 100) calls.push({ at: t, method: GMA, params: gmaParams(keys.slice(i, i + 100)) });
  }
  const rank = (c) => (c.method === GPA ? 0 : 1);
  calls.sort((a, b) => a.at - b.at || rank(a) - rank(b));
  let last = -Infinity;
  let lastGpa = -Infinity;
  for (const c of calls) {
    c.at = Math.max(c.at, last + o.gap * 1000, c.method === GPA ? lastGpa + o.gpaEvery * 1000 : 0);
    last = c.at;
    if (c.method === GPA) lastGpa = c.at;
  }
  return calls;
}

export function classify(status, body) {
  if (status === 429) return { code: '429' };
  if (status !== 200) return { code: 'other', reason: `HTTP ${status}` };
  const obj = body !== null && typeof body === 'object';
  if (obj && body.error) return { code: 'other', reason: `RPC error ${body.error.code}: ${String(body.error.message)}` };
  if (!obj || !('result' in body)) return { code: 'other', reason: 'HTTP 200 without a result' };
  return { code: '200' };
}

async function send(call, url, fetchFn, now) {
  const t0 = now();
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: call.id, method: call.method, params: call.params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON: classify() says so
    }
    return { method: call.method, ms: now() - t0, ...classify(res.status, body), result: body?.result };
  } catch (e) {
    const reason = e?.name === 'TimeoutError' ? 'timeout' : `network error ${e?.cause?.code ?? e?.name ?? ''}`.trim();
    return { method: call.method, ms: now() - t0, code: 'other', reason };
  }
}

// lp_supply of each pool the wallet made, from the 168 bytes asked for (a slice of another length is not
// read). 100 or less means withdrawn. A pool above 100 can be withdrawn too, after a burn of some LP
// (src/lpstate.js); this probe reads no LP mints, so its withdrawn count is a floor.
export function readGpa(result) {
  const lp = (Array.isArray(result) ? result : [])
    .map((a) => a?.account?.data?.[0])
    .filter((d) => typeof d === 'string')
    .map((d) => Buffer.from(d, 'base64'))
    .filter((d) => d.length === SLICE.length)
    .map((d) => d.readBigUInt64LE(LP_SUPPLY_AT));
  return { pools: lp.length, withdrawn: lp.filter((x) => x <= 100n).length };
}

export function readGma(result) {
  const v = Array.isArray(result?.value) ? result.value : [];
  return { accounts: v.length, closed: v.filter((a) => a === null).length };
}

const sorted = (v) => [...v].sort((a, b) => a - b);
function median(v) {
  const s = sorted(v);
  const m = s.length >> 1;
  return s.length ? Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null;
}
const p95 = (v) => (v.length ? Math.round(sorted(v)[Math.ceil(0.95 * v.length) - 1]) : null);

// Latency counts only replies with a result.
export function summarize(done) {
  const rows = {};
  for (const m of [GPA, GMA]) {
    const mine = done.filter((s) => s.method === m);
    const n = (code) => mine.filter((s) => s.code === code).length;
    const ms = mine.filter((s) => s.code === '200').map((s) => s.ms);
    rows[m] = { calls: mine.length, 200: n('200'), 429: n('429'), other: n('other'), median: median(ms), p95: p95(ms) };
  }
  return rows;
}

export function report(done, redact = String) {
  const cell = (v, n) => String(v ?? '-').padStart(n);
  const row = (cells) => cells[0].padEnd(20) + [6, 6, 6, 6, 11, 8].map((n, i) => cell(cells[i + 1], n)).join('');
  const lines = [row(['method', 'calls', '200', '429', 'other', 'median ms', 'p95 ms'])];
  for (const [m, r] of Object.entries(summarize(done))) lines.push(row([m, r.calls, r[200], r[429], r.other, r.median, r.p95]));
  lines.push('200: a reply with a result. other: another HTTP status, an RPC error, a timeout or a network error.');
  const other = new Map();
  for (const s of done.filter((x) => x.code === 'other')) {
    const k = `${s.method}: ${s.reason}`;
    other.set(k, (other.get(k) ?? 0) + 1);
  }
  lines.push(`Other replies: ${other.size ? [...other].map(([k, n]) => `${redact(k)} (${n})`).join('; ') : 'none'}`);
  const reads = (m) => done.filter((s) => s.method === m && s.read).map((s) => s.read);
  const g = reads(GPA);
  const sum = (k) => g.reduce((n, r) => n + r[k], 0);
  if (g.length) lines.push(`${GPA}: ${g.length} replies list ${sum('pools')} pools; ${sum('withdrawn')} have lp_supply of 100 or less (withdrawn).`);
  const w = reads(GMA).at(-1);
  if (w) lines.push(`${GMA}: the last reply has ${w.accounts} accounts, ${w.closed} of them closed.`);
  return lines;
}

// Every part of the RPC URL that can hold a key, longest first, so none of it is printed.
export function redactor(url) {
  const u = new URL(url);
  const parts = [u.href, u.pathname, u.search, u.username, u.password, ...u.pathname.split('/'), ...u.searchParams.values()]
    .filter((p) => p.length >= 6)
    .sort((a, b) => b.length - a.length);
  return (text) => parts.reduce((s, p) => s.split(p).join('***'), String(text));
}

// Error text comes from the RPC. It is redacted before it is cut, so no piece of a key is left at the cut,
// and control and direction characters are escaped, so it cannot add or hide lines.
const printable = (s) => s.replace(/[\u{0}-\u{1f}\u{7f}-\u{9f}\u{2028}\u{2029}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const progress = (done) => Object.entries(summarize(done))
  .map(([m, r]) => `${m} ${r.calls} (200: ${r[200]}, 429: ${r[429]}, other: ${r.other})`).join(', ');

export async function run(o, { url, pools, dir, fetch: fetchFn, print, now = Date.now, sleep = wait }) {
  const redact = redactor(url);
  const t = targets(pools);
  const calls = plan(o, t.wallets, t.pairs);
  const lookups = calls.filter((c) => c.method === GPA).length;
  const rounds = Math.ceil(t.pairs.length / 50);
  const start = now();
  print(`Solana RPC check against ${new URL(url).host}, from ${clock(start)} UTC. No retries.`);
  print(`Record: ${dir}, ${pools.length} pools.`);
  print(`${GPA}: ${lookups} calls at least ${o.gpaEvery} s apart, for ${Math.min(lookups, t.wallets.length)} of the ${t.wallets.length} wallets in ${t.walletsFrom}.`);
  print(`${GMA}: every ${o.every} s for ${o.minutes} min, [LP mint, SOL vault] of ${t.pairs.length} ${t.pairsFrom}, ${rounds} ${rounds === 1 ? 'call' : 'calls'} a round.`);
  if (o.gap) print(`At least ${o.gap} s between any two requests.`);
  const done = [];
  const timer = setInterval(() => print(`${clock(now())} ${progress(done)}`), 60_000);
  const stop = () => {
    print(`Stopped at ${clock(now())} UTC.`);
    for (const line of report(done, redact)) print(line);
    process.exit(130);
  };
  process.once('SIGINT', stop);
  await Promise.all(calls.map(async (c, i) => {
    await sleep(start + c.at - now());
    const { result, ...s } = await send({ ...c, id: i + 1 }, url, fetchFn, now);
    if (s.reason) s.reason = printable(redact(s.reason)).slice(0, 100);
    if (s.code === '200') s.read = c.method === GPA ? readGpa(result) : readGma(result);
    else print(`${clock(now())} ${c.method} ${s.code}${s.reason ? ` ${redact(s.reason)}` : ''}`);
    done.push(s);
  }));
  clearInterval(timer);
  process.off('SIGINT', stop);
  print(`Done at ${clock(now())} UTC.`);
  for (const line of report(done, redact)) print(line);
  return done;
}

async function main() {
  const o = options(process.argv.slice(2));
  const url = process.env.SOLANA_RPC_URL || PUBLIC_RPC;
  if (!URL.canParse(url)) throw new Error('SOLANA_RPC_URL is not a valid URL');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dir = path.join(path.resolve(root, process.env.DATA_DIR || 'data'), 'pools');
  await run(o, { url, pools: readRecord(dir), dir, fetch: globalThis.fetch, print: (line) => console.log(line) });
}

function isMain() {
  try {
    return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((e) => {
    console.error(`rpc-check: ${e.message}`);
    process.exitCode = 1;
  });
}
