// The HTTP side: the pages, the JSON API, the skip list and /healthz. GET and HEAD only.
// ctx (from server.js): mode, store, creators {entries, get}, now, replay {from, to} or null, checker,
// stats() (tracker stats, live), usage() (cg.js usageToday, live), blocked() (replay), state() {watchSince,
// gaps}, events(pool) (that pool's events.jsonl lines), publicDir, publicUrl (PUBLIC_URL or ''), flyClientIp,
// rule, study, settings, log.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { ATTRIBUTION, flagsPayload, flagsText, creatorOf, creatorEntry, lpDownPercent, updatedAt } from './flags.js';
import { summary, csv, counted, notCountedReason, pullTime, kaplanMeier, rowsFor, rowRisk, atRisk, REPLAY_NOTE } from './record.js';
import { isAddress } from './solana.js';
import { attributionLine } from './util.js';
import { toll } from './lp.js';
import { redact } from './log.js';

const MIN = 60_000;
const DAY = 86_400_000;
const WATCH_OK_MS = 120_000; // /healthz answers 503 when the watch has not run for this long (live)
const DELAYED_MS = 60_000; // the board's 'Solana reads delayed'
const PULLS_ON_BOARD = 25;
const PULLS_PER_PAGE = 50;
const LIQ_ON_PAGE = 200; // the newest liquidity transactions on the pool page; liqTotal says how many there are
const SPARK_POINTS = 48;
const GZIP_MIN = 1024;
const OPEN = new Set(['trading', 'quiet']);

export const SECURITY = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data: https://assets.geckoterminal.com https://coin-images.coingecko.com https://assets.coingecko.com; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const JSON_TYPE = 'application/json; charset=utf-8';
const STATIC_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*\.[a-z0-9]+$/;
// '/', '/record', '/check/<address>', and '/check' or '/check/' (the page asks for an address).
const PAGES = /^\/(?:record|check(?:\/[^/]*)?)?$/;
// A page path with a trailing slash: redirected to the path without it.
const SLASHED = /^\/(record|check\/[^/]+)\/+$/;

// ---------------------------------------------------------------- share tags (Open Graph, X)

// index.html carries this line; page() puts the share tags in its place.
export const SHARE_MARK = '<!-- share tags -->';
const SITE = 'Tollbooth';
const SHARE_TEXT = 'Busy new PumpSwap pools whose maker holds all the liquidity, followed on Solana until the liquidity leaves. Paste a token before a trade, or read the flags as a skip list. Powered by Coingecko API.';
// public/og.png: the board in replay at 1200x630.
export const SHARE_IMAGE = Object.freeze({ path: '/og.png', type: 'image/png', width: 1200, height: 630, alt: 'The Tollbooth board: the record of flagged PumpSwap pools and how fast their liquidity was pulled.' });
// A plain host name or IPv4 address, and an optional port: nothing else from a Host header gets into a page.
const PLAIN_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::(\d{1,5}))?$/i;
// A path that goes into og:url as it is: the pages' own paths are made of these characters.
const PLAIN_PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/;

// The site's origin for absolute URLs: PUBLIC_URL when it is an http(s) URL, else the request's Host header
// when it is a plain host name with an optional port (https, or http for localhost and 127.0.0.1). Any other
// Host: null, and the page gets no absolute URL.
export function siteOrigin(publicUrl, host) {
  if (publicUrl) {
    try {
      const u = new URL(publicUrl);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) return u.origin;
    } catch {
      // not a URL: the Host header below
    }
  }
  if (typeof host !== 'string' || host.length > 260) return null;
  const m = PLAIN_HOST.exec(host);
  if (!m || (m[1] !== undefined && Number(m[1]) > 65535)) return null;
  const h = host.toLowerCase();
  const name = h.replace(/:\d+$/, '');
  return `${name === 'localhost' || name === '127.0.0.1' ? 'http' : 'https'}://${h}`;
}

const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The page's title for a share: what app.js puts in document.title, before the data is read.
export function shareTitle(pathname, status = 200) {
  if (status === 404) return `Not found · ${SITE}`;
  if (pathname === '/record') return `Track record · ${SITE}`;
  if (pathname.startsWith('/check')) {
    const a = pathname.slice('/check/'.length);
    return isAddress(a) ? `Check ${a.slice(0, 4)}…${a.slice(-4)} · ${SITE}` : `Check · ${SITE}`;
  }
  return SITE;
}

// The share tags for one page: og:title, og:description, og:url and og:image (absolute, from origin; left
// out when origin is null) and the X card.
export function shareTags({ origin, pathname, status = 200 }) {
  const tags = [
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', SITE],
    ['property', 'og:title', shareTitle(pathname, status)],
    ['property', 'og:description', SHARE_TEXT],
  ];
  if (origin) {
    if (PLAIN_PATH.test(pathname)) tags.push(['property', 'og:url', `${origin}${pathname}`]);
    tags.push(
      ['property', 'og:image', `${origin}${SHARE_IMAGE.path}`],
      ['property', 'og:image:type', SHARE_IMAGE.type],
      ['property', 'og:image:width', String(SHARE_IMAGE.width)],
      ['property', 'og:image:height', String(SHARE_IMAGE.height)],
      ['property', 'og:image:alt', SHARE_IMAGE.alt],
    );
  }
  tags.push(['name', 'twitter:card', 'summary_large_image']);
  return tags.map(([k, name, content]) => `<meta ${k}="${name}" content="${escapeAttr(content)}">`).join('\n  ');
}

const IMAGE_HOSTS = new Set(['assets.geckoterminal.com', 'coin-images.coingecko.com', 'assets.coingecko.com']);
function safeImage(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && IMAGE_HOSTS.has(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

const finite = (x) => (Number.isFinite(x) ? x : null);
const round1 = (x) => Math.round(x * 10) / 10;
// The creators' entries as they are (a Map live, an object in replay): no copy per request.
const creatorsOf = (ctx) => ctx.creators.entries?.() ?? ctx.creators.snapshot();

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

const AT_FLAG = ['turnoverDay', 'turnoverLastHour', 'buyers', 'sellers', 'tradesPerWallet', 'reserveUsd', 'liquidityUsd', 'solSideUsd', 'ageHours'];
const LAST = ['at', 'reserveUsd', 'liquidityUsd', 'solSideUsd', 'solOnChain', 'volH1', 'volH24', 'buys24h', 'sells24h', 'buyers24h', 'sellers24h', 'traders24h', 'apiStale'];
const CHAIN = ['creator', 'canonical', 'lpMint', 'solVault', 'solIsBase', 'coinCreator', 'lpSupplyAtFlag', 'lpSupplyNow', 'solAtFlag', 'peakSol', 'solNow', 'solAt', 'lastSig', 'historyFrom', 'otherTxs'];
const PULL = ['at', 'seenAt', 'sig', 'signers', 'feePayer', 'byCreator', 'solOut', 'shape', 'followUps', 'source'];

// At most n points spread over the series, the last one kept.
function spark(points, n = SPARK_POINTS) {
  if (points.length <= n) return points;
  const out = [];
  for (let i = 0; i < n - 1; i++) out.push(points[Math.floor((i * (points.length - 1)) / (n - 1))]);
  out.push(points.at(-1));
  return out;
}

function byCreatorMap(pools) {
  const out = new Map();
  for (const p of pools) {
    const w = creatorOf(p);
    if (!w) continue;
    if (!out.has(w)) out.set(w, []);
    out.get(w).push(p);
  }
  return out;
}

function creatorCell(p, creators, mine) {
  const wallet = creatorOf(p);
  if (!wallet) return null;
  const h = creatorEntry(creators, wallet);
  const here = mine.get(wallet) || [];
  return {
    wallet, made: finite(h?.made), withdrawn: finite(h?.withdrawn), readAt: finite(h?.readAt),
    flaggedHere: here.length, pulledHere: here.filter((x) => x.status === 'pulled').length,
  };
}

// The 'Next 30 min' cell at the pool's own minutes since the flag, or why it is blank: a pool the record
// does not count (lpBurned, lpUnread, coldStart for a late flag, seenEmpty) or fewer than 10 pools at risk.
function next30Cell(p, km, minutes) {
  const why = notCountedReason(p);
  if (why) return { rate: null, atRisk: null, why };
  const risk = rowRisk(km, minutes);
  return risk ? { ...risk, why: null } : { rate: null, atRisk: atRisk(km, minutes), why: 'fewAtRisk' };
}

// A flagged pool still trading or quiet, for the board's 'Trading now'.
function tradingRow(p, { now, km, creators, mine, live }) {
  const c = p.chain || {};
  const minutes = (now - p.flaggedAt) / MIN;
  const sol = (Array.isArray(p.sol) ? p.sol : []).filter((x) => x[0] >= p.flaggedAt);
  return {
    pool: p.pool, mint: p.baseMint ?? null, symbol: p.symbol ?? null, name: p.name ?? null, image: live ? safeImage(p.image) : null,
    status: p.status, createdAt: finite(p.createdAt), flaggedAt: p.flaggedAt,
    poolAgeAtFlagMin: Number.isFinite(p.createdAt) ? (p.flaggedAt - p.createdAt) / MIN : null,
    reasons: p.reasons || [], atFlag: pick(p.atFlag, AT_FLAG),
    solNow: finite(c.solNow), solAt: finite(c.solAt), solAtFlag: finite(c.solAtFlag),
    solChangePct: c.solAtFlag > 0 && Number.isFinite(c.solNow) ? round1(100 * (c.solNow / c.solAtFlag - 1)) : null,
    lpDownPct: lpDownPercent(p), spark: spark(sol),
    next30: next30Cell(p, km, minutes),
    counted: counted(p), notCountedReason: notCountedReason(p), walletMade: p.walletMade ?? null, lpBurned: !!p.lpBurned, coldStart: !!p.coldStart,
    creator: creatorCell(p, creators, mine),
  };
}

// One pull or emptied pool, for the board and the record. An emptied pool was sold out, not withdrawn:
// shape 'sold out', no transaction.
function pullRow(p) {
  const emptied = p.status === 'emptied';
  const pull = (!emptied && p.pull) || {};
  const at = endTime(p);
  return {
    kind: emptied ? 'emptied' : 'pull',
    pool: p.pool, mint: p.baseMint ?? null, symbol: p.symbol ?? null, createdAt: finite(p.createdAt), flaggedAt: p.flaggedAt,
    pulledAt: finite(pull.at), emptiedAt: emptied ? finite(p.emptiedAt) : null, seenAt: finite(pull.seenAt), time: at,
    minutesToPull: at === null ? null : (at - p.flaggedAt) / MIN,
    solOut: finite(pull.solOut), signers: Array.isArray(pull.signers) ? pull.signers : null, byCreator: typeof pull.byCreator === 'boolean' ? pull.byCreator : null,
    shape: emptied ? 'sold out' : pull.shape ?? null, sig: pull.sig ?? null, source: pull.source ?? null,
    seenAfterMs: Number.isFinite(pull.at) && Number.isFinite(pull.seenAt) ? pull.seenAt - pull.at : null,
    followUps: Array.isArray(pull.followUps) ? pull.followUps.length : 0,
    counted: counted(p), notCountedReason: notCountedReason(p),
  };
}

// When a pool's liquidity left: the pull, or the time it was found emptied.
function endTime(p) {
  if (p.status === 'pulled') return pullTime(p);
  if (p.status === 'emptied') return finite(p.emptiedAt);
  return null;
}
const ended = (p) => p.status === 'pulled' || p.status === 'emptied';
const newestEnd = (a, b) => (endTime(b) ?? 0) - (endTime(a) ?? 0) || (a.pool < b.pool ? -1 : 1);
// A pull v1 found in the API's liquidity events whose transaction was never read on Solana (no signer read).
const apiOnlyPull = (p) => p.status === 'pulled' && p.pull?.source === 'v1' && typeof p.pull?.byCreator !== 'boolean';
// pulls counts every pulled pool; apiOnly says how many of them are known only from v1's API reading.
const tally = (rows) => ({
  pulls: rows.filter((p) => p.status === 'pulled').length,
  emptied: rows.filter((p) => p.status === 'emptied').length,
  apiOnly: rows.filter(apiOnlyPull).length,
});

function emptyRow(p) {
  return { pool: p.pool, mint: p.baseMint ?? null, symbol: p.symbol ?? null, apiReserveUsd: finite(p.atFlag?.reserveUsd), solInVault: finite(p.chain?.solAtFlag), firstSeenAt: p.flaggedAt };
}

function shortRow(p) {
  return { pool: p.pool, mint: p.baseMint ?? null, symbol: p.symbol ?? null, flaggedAt: p.flaggedAt, status: p.status, pulledAt: pullTime(p), emptiedAt: finite(p.emptiedAt) };
}

function signerCoverage(all) {
  const pulls = all.filter((p) => counted(p) && p.status === 'pulled');
  return { pulls: pulls.length, read: pulls.filter((p) => Array.isArray(p.pull?.signers)).length };
}

function statusLine(ctx, now) {
  const s = ctx.stats?.() ?? null;
  const u = ctx.usage?.() ?? null;
  const lastWatchAt = finite(s?.lastWatchAt);
  return {
    mode: ctx.mode, lastWatchAt, lastScanAt: finite(s?.lastScanAt), lastApiCallAt: finite(u?.lastCallAt), lastApiOkAt: finite(u?.lastOkAt),
    solanaDelayed: ctx.mode === 'live' && (lastWatchAt === null || now - lastWatchAt > DELAYED_MS),
    problems: s?.problems ? Object.keys(s.problems) : [],
  };
}

export function boardPayload(ctx) {
  const now = ctx.now();
  const all = ctx.store.all();
  const creators = creatorsOf(ctx);
  const km = kaplanMeier(rowsFor(all, now));
  const mine = byCreatorMap(all);
  const live = ctx.mode === 'live';
  const trading = all.filter((p) => OPEN.has(p.status)).sort((a, b) => b.flaggedAt - a.flaggedAt || (a.pool < b.pool ? -1 : 1));
  const recent = all.filter((p) => ended(p) && endTime(p) !== null && now - endTime(p) <= DAY).sort(newestEnd);
  return {
    now,
    status: statusLine(ctx, now),
    settings: ctx.settings ?? null,
    record: summary(all, now),
    trading: trading.map((p) => tradingRow(p, { now, km, creators, mine, live })),
    pulled: { last24h: recent.length, ...tally(recent), rows: recent.slice(0, PULLS_ON_BOARD).map(pullRow) },
    alreadyEmpty: all.filter((p) => notCountedReason(p) === 'seenEmpty').sort((a, b) => b.flaggedAt - a.flaggedAt).map(emptyRow),
  };
}

export function recordPayload(ctx, page = 1) {
  const now = ctx.now();
  const all = ctx.store.all();
  const pulls = all.filter(ended).sort(newestEnd);
  const pages = Math.max(1, Math.ceil(pulls.length / PULLS_PER_PAGE));
  const at = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  const left = (reason) => all.filter((p) => notCountedReason(p) === reason).sort((a, b) => b.flaggedAt - a.flaggedAt);
  const st = ctx.state?.() ?? {};
  return {
    now,
    record: summary(all, now),
    pulls: { page: at, perPage: PULLS_PER_PAGE, pages, total: pulls.length, ...tally(pulls), rows: pulls.slice((at - 1) * PULLS_PER_PAGE, at * PULLS_PER_PAGE).map(pullRow) },
    notCounted: {
      seenEmpty: left('seenEmpty').map(emptyRow), lpBurned: left('lpBurned').map(shortRow), coldStart: left('coldStart').map(shortRow), lpUnread: left('lpUnread').map(shortRow),
    },
    watch: { since: finite(st.watchSince), gaps: Array.isArray(st.gaps) ? st.gaps : [] },
    study: ctx.study ?? null,
  };
}

export function poolPayload(ctx, p) {
  const now = ctx.now();
  const wallet = creatorOf(p);
  const h = creatorEntry(creatorsOf(ctx), wallet);
  const sol = Array.isArray(p.sol) ? p.sol : [];
  return {
    now,
    pool: {
      pool: p.pool, name: p.name ?? null, symbol: p.symbol ?? null, mint: p.baseMint ?? null, image: ctx.mode === 'live' ? safeImage(p.image) : null,
      createdAt: finite(p.createdAt), flaggedAt: p.flaggedAt, reasons: p.reasons || [], status: p.status,
      walletMade: p.walletMade ?? null, lpBurned: !!p.lpBurned, coldStart: !!p.coldStart, seenEmpty: !!p.seenEmpty,
      counted: counted(p), notCountedReason: notCountedReason(p),
      emptiedAt: finite(p.emptiedAt), stoppedAt: finite(p.stoppedAt), lastTradeAt: finite(p.lastTradeAt), updatedAt: updatedAt(p),
      atFlag: pick(p.atFlag, AT_FLAG), last: pick(p.last, LAST), chain: pick(p.chain, CHAIN), lpDownPct: lpDownPercent(p),
      pull: p.status === 'pulled' || p.pull ? pick(p.pull, PULL) : null,
      rates: pick(p.rates, ['lpBps', 'protocolBps', 'creatorBps', 'tier']), volume: pick(p.volume, ['lifeUsd', 'exact']),
      fees: toll(p.volume?.lifeUsd, p.rates),
    },
    // Entries saved before burned and unclear were counted (a replay of an older recording) have neither: 0,
    // as /api/check gives them (src/replay.js creator). No entry: null, like made.
    creator: wallet ? {
      wallet, made: finite(h?.made), withdrawn: finite(h?.withdrawn), open: finite(h?.open),
      burned: finite(h?.made) === null ? null : finite(h?.burned) ?? 0, unclear: finite(h?.made) === null ? null : finite(h?.unclear) ?? 0, readAt: finite(h?.readAt),
    } : null,
    sol,
    // Pools recorded before v2 have only the 5-minute USD series.
    series: sol.length >= 2 ? [] : Array.isArray(p.series) ? p.series : [],
    liq: Array.isArray(p.liq) ? p.liq.slice(-LIQ_ON_PAGE) : [],
    liqTotal: Array.isArray(p.liq) ? p.liq.length : 0,
    events: [...(ctx.events?.(p.pool) ?? [])].sort((a, b) => (a.t ?? 0) - (b.t ?? 0)),
  };
}

// events.jsonl read as it grows (only the new bytes on each call), grouped by pool: for the pool page.
export function eventLog(file) {
  const byPool = new Map();
  let offset = 0;
  let rest = Buffer.alloc(0);
  const add = (line) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (!e || typeof e.pool !== 'string' || typeof e.type !== 'string') return;
    if (!byPool.has(e.pool)) byPool.set(e.pool, []);
    byPool.get(e.pool).push(e);
  };
  return function eventsOf(pool) {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      return byPool.get(pool) ?? [];
    }
    if (size < offset) {
      byPool.clear();
      offset = 0;
      rest = Buffer.alloc(0);
    }
    if (size > offset) {
      const buf = Buffer.alloc(size - offset);
      const fd = fs.openSync(file, 'r');
      try {
        offset += fs.readSync(fd, buf, 0, buf.length, offset);
      } finally {
        fs.closeSync(fd);
      }
      const all = Buffer.concat([rest, buf]);
      const end = all.lastIndexOf(10) + 1; // a line still being written waits for the next call
      for (const line of all.subarray(0, end).toString('utf8').split('\n')) if (line.trim()) add(line);
      rest = all.subarray(end);
    }
    return byPool.get(pool) ?? [];
  };
}

const watchOk = (ctx, s, now) => ctx.mode !== 'live' || (Number.isFinite(s?.lastWatchAt) && now - s.lastWatchAt <= WATCH_OK_MS);

// RPC error texts are redacted where they are kept (solana.js); this is a second pass for a public page.
function scrubbed(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(redact(value));
  } catch {
    return null;
  }
}

export function healthPayload(ctx) {
  const now = ctx.now();
  const s = ctx.stats?.() ?? null;
  const all = ctx.store.all();
  const st = ctx.state?.() ?? {};
  const lastWatchAt = finite(s?.lastWatchAt);
  return {
    ok: watchOk(ctx, s, now),
    now,
    pools: all.length,
    coingecko: ctx.usage?.() ?? null,
    check: ctx.checker.creditsToday(),
    rpc: scrubbed(s?.rpc),
    watch: { lastAt: lastWatchAt, last: s?.watch ?? null },
    scan: { lastAt: finite(s?.lastScanAt), last: s?.scan ?? null },
    track: s?.track ?? null,
    newPools: s?.newPools ?? null,
    creators: s?.creators ?? null,
    signers: signerCoverage(all),
    backfill: s?.backfill ?? null,
    watchSince: finite(st.watchSince),
    gaps: Array.isArray(st.gaps) ? st.gaps : [],
    problems: s?.problems ?? {},
    ...(ctx.mode === 'replay' ? { blocked: ctx.blocked?.() ?? null, unmigrated: ctx.store.unmigrated ?? [] } : {}),
  };
}

// The client's address for the per-IP check limit: Fly's header only behind Fly, else the socket.
export function clientIp(req, flyClientIp) {
  const fly = req.headers['fly-client-ip'];
  return flyClientIp && typeof fly === 'string' && fly ? fly : req.socket.remoteAddress ?? '';
}

function send(req, res, status, type, body, { headers = {}, gzip = 'large' } = {}) {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const h = { ...SECURITY, 'content-type': type, 'cache-control': 'no-store', ...headers };
  const accepts = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  if (gzip && accepts && (gzip === 'always' || buf.length >= GZIP_MIN)) {
    buf = zlib.gzipSync(buf);
    h['content-encoding'] = 'gzip';
    h.vary = 'accept-encoding';
  }
  h['content-length'] = buf.length;
  res.writeHead(status, h);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

const CORS = { 'access-control-allow-origin': '*' };

export function createHandler(ctx) {
  // Every JSON body starts with the attribution and the mode, and in replay the recorded span. A body's own
  // copies of these cannot change them.
  const head = () => ({ attribution: { ...ATTRIBUTION }, mode: ctx.mode, ...(ctx.replay ? { replay: { ...ctx.replay } } : {}) });
  const json = (req, res, status, body, opts) => send(req, res, status, JSON_TYPE, JSON.stringify({ ...head(), ...body, ...head() }), opts);
  const fail = (req, res, status, error, opts) => json(req, res, status, { error }, opts);

  // The page shell; app.js picks the page from the path. status 404 for a path that is no page: the shell
  // then says so ('No page here. Go to the board.') instead of the browser showing a JSON body. The share
  // tags go in at SHARE_MARK, with absolute URLs from PUBLIC_URL or the request's Host.
  function page(req, res, url, status = 200) {
    fs.readFile(path.join(ctx.publicDir, 'index.html'), 'utf8', (err, html) => {
      if (err) return fail(req, res, 404, 'not found');
      const tags = shareTags({ origin: siteOrigin(ctx.publicUrl, req.headers.host), pathname: url.pathname, status });
      send(req, res, status, TYPES['.html'], html.replace(SHARE_MARK, () => tags), { headers: { 'cache-control': 'no-cache' }, gzip: false });
    });
  }

  function redirect(req, res, to) {
    send(req, res, 308, 'text/plain; charset=utf-8', `See ${to}\n`, { headers: { location: to }, gzip: false });
  }

  function file(req, res, name) {
    const ext = path.extname(name);
    if (!STATIC_NAME.test(name) || !TYPES[ext] || name === 'index.html') return fail(req, res, 404, 'not found');
    fs.readFile(path.join(ctx.publicDir, name), (err, buf) => {
      if (err) return fail(req, res, 404, 'not found');
      send(req, res, 200, TYPES[ext], buf, { headers: { 'cache-control': 'no-cache' }, gzip: false });
    });
  }

  function flags(req, res, url, text) {
    const since = url.searchParams.get('since');
    const status = url.searchParams.get('status');
    if (since !== null && !/^\d{1,16}$/.test(since)) return fail(req, res, 400, 'since must be a time in ms', { headers: CORS });
    if (status !== null && status !== 'all') return fail(req, res, 400, 'status can only be all', { headers: CORS });
    const payload = flagsPayload(ctx.store.all(), { creators: creatorsOf(ctx), now: ctx.now(), since: since === null ? null : Number(since), statusAll: status === 'all', mode: ctx.mode, rule: ctx.rule });
    if (text) return send(req, res, 200, 'text/plain; charset=utf-8', flagsText(payload), { headers: CORS, gzip: 'always' });
    return json(req, res, 200, payload, { headers: CORS, gzip: 'always' });
  }

  async function check(req, res, url) {
    const r = await ctx.checker.check(url.searchParams.get('address') ?? '', clientIp(req, ctx.flyClientIp));
    if (r.error === 'bad_address') return fail(req, res, 400, r.message);
    // retry-after: when the oldest check in the per-IP window leaves it; a few seconds when all slots are busy.
    if (r.error === 'rate_limited') return fail(req, res, 429, r.message, { headers: { 'retry-after': String(Number.isInteger(r.retryAfter) && r.retryAfter > 0 ? r.retryAfter : 60) } });
    if (r.error === 'busy') return fail(req, res, 503, r.message, { headers: { 'retry-after': '5' } });
    return json(req, res, 200, r);
  }

  return async function handle(req, res) {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return fail(req, res, 405, 'method not allowed', { headers: { allow: 'GET, HEAD' } });
      let url;
      try {
        url = new URL(req.url, 'http://localhost');
      } catch {
        return fail(req, res, 400, 'bad url');
      }
      const p = url.pathname;
      if (PAGES.test(p)) return page(req, res, url);
      const slashed = SLASHED.exec(p);
      if (slashed) return redirect(req, res, `/${slashed[1]}${url.search}`);
      if (p === '/api/board') return json(req, res, 200, boardPayload(ctx));
      if (p === '/api/record') {
        const n = url.searchParams.get('page');
        if (n !== null && !/^\d{1,6}$/.test(n)) return fail(req, res, 400, 'page must be a whole number', { headers: CORS });
        return json(req, res, 200, recordPayload(ctx, n === null ? 1 : Number(n)), { headers: CORS });
      }
      if (p === '/api/record.csv') {
        const replay = ctx.mode === 'replay';
        return send(req, res, 200, 'text/csv; charset=utf-8', csv(ctx.store.all(), { replay }), {
          headers: { ...CORS, 'content-disposition': 'attachment; filename="tollbooth-record.csv"', 'x-attribution': `${attributionLine()}${replay ? REPLAY_NOTE : ''}` },
        });
      }
      if (p === '/api/flags') return flags(req, res, url, false);
      if (p === '/api/flags.txt') return flags(req, res, url, true);
      if (p === '/api/check') return await check(req, res, url);
      if (p.startsWith('/api/pools/')) {
        const id = p.slice('/api/pools/'.length);
        const pool = isAddress(id) ? ctx.store.get(id) : null;
        if (!pool) return fail(req, res, 404, 'not in the record');
        return json(req, res, 200, poolPayload(ctx, pool));
      }
      if (p === '/healthz') {
        const body = healthPayload(ctx);
        return json(req, res, body.ok ? 200 : 503, body);
      }
      // The Fly check: 200 while the process serves. Slow Solana reads show on /healthz, and the board,
      // the skip list and the check keep serving meanwhile.
      if (p === '/livez') return json(req, res, 200, { ok: true, now: ctx.now(), watchOk: watchOk(ctx, ctx.stats?.() ?? null, ctx.now()) });
      if (p.lastIndexOf('/') === 0 && p.length > 1 && path.extname(p)) return file(req, res, p.slice(1));
      // Outside the API, a path with no file name is a page that does not exist: the shell, with 404.
      if (!p.startsWith('/api/') && !path.extname(p)) return page(req, res, url, 404);
      return fail(req, res, 404, 'not found');
    } catch (e) {
      ctx.log?.warn('request failed', req.url, e);
      if (!res.headersSent) fail(req, res, 500, 'server error');
      else res.destroy();
    }
  };
}

export function createServer(ctx) {
  const server = http.createServer(createHandler(ctx));
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  return server;
}
