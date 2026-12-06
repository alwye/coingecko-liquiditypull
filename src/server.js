import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, assertConfig } from './config.js';
import { log } from './log.js';
import { usageToday, keepUsage } from './cg.js';
import { toll } from './lp.js';
import { isAddress } from './solana.js';
import { summary as recordSummary } from './record.js';
import { ATTRIBUTION } from './flags.js';
import { createApp } from './app.js';

assertConfig();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const dataDir = path.resolve(root, config.dataDir);
keepUsage(dataDir);
const app = createApp({ dataDir });
const { store, tracker } = app;

const SECURITY = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data: https://assets.geckoterminal.com https://coin-images.coingecko.com https://assets.coingecko.com; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

function json(res, status, body) {
  res.writeHead(status, { ...SECURITY, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ attribution: ATTRIBUTION, mode: 'live', ...body }));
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

// What the board shows for one pool. No raw API payloads go to the browser.
function summary(p) {
  const t = toll(p.volume?.lifeUsd ?? 0, p.rates);
  return {
    pool: p.pool,
    name: p.name,
    symbol: p.symbol,
    mint: p.baseMint,
    image: safeImage(p.image),
    createdAt: p.createdAt,
    flaggedAt: p.flaggedAt,
    reasons: p.reasons,
    status: p.status,
    walletMade: p.walletMade ?? null,
    lpBurned: !!p.lpBurned,
    coldStart: !!p.coldStart,
    seenEmpty: !!p.seenEmpty,
    changedAt: p.changedAt ?? null,
    pull: p.pull ?? null,
    emptiedAt: p.emptiedAt ?? null,
    solNow: p.chain?.solNow ?? null,
    atFlag: p.atFlag,
    last: p.last,
    canonical: p.chain?.canonical ?? null,
    creator: p.chain?.creator ?? null,
    rates: p.rates ? { lpBps: p.rates.lpBps, protocolBps: p.rates.protocolBps, creatorBps: p.rates.creatorBps } : null,
    volumeUsd: p.volume?.lifeUsd ?? null,
    volumeExact: !!p.volume?.exact,
    toll: t,
    owner: p.owner ? { outsideWallets: p.owner.outsideWallets, outsideUsd: p.owner.outsideUsd, removes: p.owner.removes } : null,
    ownerAt: p.ownerAt ?? p.flaggedAt,
    drain: p.drain
      ? { at: p.drain.at, usd: p.drain.usd, wallet: p.drain.wallet, tx: p.drain.tx, removes: p.drain.removes ?? null, byCreator: p.drain.byCreator, how: p.drain.how, pending: !!p.drain.pendingUntil }
      : null,
  };
}

function notice() {
  const list = Object.values(tracker.problems);
  if (!list.length) return null;
  if (list.some((x) => x.budget)) return 'The daily API budget is used up. Pools are still read on Solana. The rest starts again after midnight UTC.';
  if (tracker.problems.watch) return 'The last reads on Solana failed. Retrying.';
  if (tracker.problems.track) return 'The last check failed, so some figures may be out of date. Retrying.';
  return 'The last scan for new pools failed. Retrying.';
}

function board() {
  const now = Date.now();
  const all = store.all();
  const byRecent = (a, b) => b.flaggedAt - a.flaggedAt;
  return {
    now,
    lastScan: tracker.lastScan,
    scanFailed: !!tracker.problems.scan,
    lastCheckAt: tracker.lastTrack?.at ?? null,
    nextScanAt: tracker.state.lastScanAt ? tracker.state.lastScanAt + config.scanMinutes * 60_000 : null,
    notice: notice(),
    settings: { scanMinutes: config.scanMinutes, trackMinutes: config.trackMinutes, watchSeconds: config.watchSeconds, followHours: config.followHours },
    record: recordSummary(all, now),
    live: all.filter((p) => p.status === 'trading').sort(byRecent).map(summary),
    pulled: all.filter((p) => p.status === 'pulled' || p.status === 'emptied').sort((a, b) => (b.pull?.at ?? b.emptiedAt ?? 0) - (a.pull?.at ?? a.emptiedAt ?? 0)).slice(0, 60).map(summary),
    other: all.filter((p) => p.status === 'quiet' || p.status === 'stopped').sort(byRecent).slice(0, 30).map(summary),
  };
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(publicDir, rel));
  if (!file.startsWith(publicDir + path.sep)) return json(res, 404, { error: 'not found' });
  fs.readFile(file, (err, buf) => {
    if (err) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { ...SECURITY, 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return json(res, 400, { error: 'bad url' });
  }
  const p = url.pathname;
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
  if (p === '/api/board') return json(res, 200, board());
  if (p.startsWith('/api/pools/')) {
    const id = p.slice('/api/pools/'.length);
    const pool = isAddress(id) ? store.get(id) : null;
    if (!pool) return json(res, 404, { error: 'not found' });
    return json(res, 200, { ...summary(pool), sol: pool.sol ?? [], liq: pool.liq ?? [], series: pool.series ?? [], events: pool.events ?? [] });
  }
  if (p === '/healthz') return json(res, 200, { ok: true, usage: usageToday(), pools: store.all().length, tracker: app.stats() });
  return serveStatic(req, res, p);
});

server.listen(config.port, config.host, () => {
  try {
    app.start();
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }
  log.info(`Tollbooth on http://${config.host}:${config.port}, ${store.all().length} pools on file in ${dataDir}`);
});

// Stop timers, wait up to 10 s for running jobs, save pools, creators.json, state.json and (on exit)
// usage.json, remove server.pid.
let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info(`${signal}: stopping`);
  server.close();
  setTimeout(() => process.exit(1), 20_000).unref();
  try {
    const out = await app.stop();
    log.info(`stopped: ${out.pools} pools saved, creators.json and state.json saved, server.pid removed`);
  } catch (e) {
    log.error('stop failed', e);
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
