// Liquidity Pull's server. Live: node src/server.js, with COINGECKO_API_KEY and Solana.
// Replay: node src/server.js --replay [file] (the newest replay/*.json.gz by default): no key, no network,
// and the clock stopped at the end of the recording.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockNetwork, blockedCalls } from './offline.js';

const args = process.argv.slice(2);
const replayAt = args.indexOf('--replay');
const replay = replayAt !== -1;
// Before any other app module loads.
if (replay) blockNetwork();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { config, assertConfig } = await import('./config.js');
const { log } = await import('./log.js');
const { createServer, eventLog, siteOrigin } = await import('./routes.js');
const { Checker } = await import('./check.js');
const { summary } = await import('./record.js');
const { RULE, ruleText } = await import('./flags.js');

// replay/record-<day>.json.gz files sort by day: the last is the newest.
function newestSnapshot(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json.gz')).sort().map((f) => path.join(dir, f)).at(-1) ?? null;
  } catch {
    return null;
  }
}

function readStudy() {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'studies', 'toll-2026-12-06.json'), 'utf8'));
  } catch {
    return null;
  }
}

// The record summary for the check's box, built at most once a minute.
function cachedSummary(store, now) {
  let c = null;
  return () => {
    const t = now();
    if (!c || t - c.at >= 60_000 || t < c.at) c = { at: t, s: summary(store.all(), t) };
    return c.s;
  };
}

const utc = (ms) => (Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'unknown');

let app;
let ctx;
let started;
if (replay) {
  const arg = args[replayAt + 1];
  const file = arg && !arg.startsWith('-') ? path.resolve(arg) : newestSnapshot(path.join(root, 'replay'));
  if (!file) {
    log.error('No snapshot in replay/. Make one with: npm run snapshot -- <data folder>');
    process.exit(1);
  }
  const { loadSnapshot } = await import('./replay.js');
  const { createReplayApp } = await import('./app.js');
  app = createReplayApp(loadSnapshot(file));
  // A replay check reads nothing outside the process, so it has no per-IP limit.
  const checker = new Checker({
    rpc: async () => { throw new Error('replay: no network'); },
    cg: null, store: app.store, creatorHistory: (wallet) => app.creators.get(wallet), recordStats: cachedSummary(app.store, app.now),
    now: app.now, limitNow: Date.now, perIp: Infinity, mode: 'replay',
  });
  const byPool = new Map();
  for (const e of app.store.events) {
    if (!byPool.has(e.pool)) byPool.set(e.pool, []);
    byPool.get(e.pool).push(e);
  }
  ctx = {
    mode: 'replay', store: app.store, creators: app.creators, now: app.now, replay: app.replay, checker, state: app.state, blocked: blockedCalls, rule: RULE,
    events: (pool) => byPool.get(pool) ?? [],
  };
  started = `Replay of ${path.basename(file)}: ${app.store.all().length} pools recorded ${utc(app.replay.from)} to ${utc(app.replay.to)}. No network.`;
} else {
  // No key: one log line with the message, no stack trace.
  try {
    assertConfig();
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }
  const { api, keepUsage, usageToday, checkLedger } = await import('./cg.js');
  const { createApp } = await import('./app.js');
  const dataDir = path.resolve(root, config.dataDir);
  keepUsage(dataDir);
  app = createApp({ dataDir });
  const now = Date.now;
  const checker = new Checker({
    rpc: app.rpc, cg: api, store: app.store,
    creatorHistory: (wallet, opts) => app.creators.history(wallet, opts), enqueueCreator: (wallet) => app.creators.enqueue(wallet, { fromCheck: true }),
    recordStats: cachedSummary(app.store, now), ledger: checkLedger, creditsPerDay: config.checkCallsPerDay, perIp: config.checksPerIp, mode: 'live',
  });
  ctx = {
    mode: 'live', store: app.store, creators: app.creators, now, replay: null, checker,
    stats: () => app.stats(), usage: usageToday, state: () => app.tracker.state, rule: ruleText(config),
    events: eventLog(path.join(dataDir, 'events.jsonl')),
  };
  started = `${app.store.all().length} pools on file in ${dataDir}`;
}
Object.assign(ctx, {
  publicDir: path.join(root, 'public'),
  publicUrl: config.publicUrl,
  flyClientIp: !!process.env.FLY_APP_NAME, // trust Fly-Client-IP only behind Fly's proxy
  study: readStudy(),
  settings: { scanMinutes: config.scanMinutes, trackMinutes: config.trackMinutes, watchSeconds: config.watchSeconds, followHours: config.followHours },
  log,
});

// A PUBLIC_URL that is not an http(s) URL is not used: the share tags take each request's Host instead.
if (config.publicUrl && !siteOrigin(config.publicUrl, null)) log.warn('PUBLIC_URL is not an http(s) URL, so share links use each request\'s host.');

const server = createServer(ctx);
// The port taken (often 3000 on a dev machine) or not allowed: one log line, no stack trace. The app has not
// started, so there is nothing to save. An error once listening throws, as it did with no handler.
server.on('error', (e) => {
  if (server.listening) throw e;
  const cmd = replay ? 'npm run replay' : 'npm start';
  log.error(e.code === 'EADDRINUSE'
    ? `Port ${config.port} is in use. Try another port: PORT=${config.port + 1} ${cmd}`
    : `Cannot listen on ${config.host}:${config.port}: ${e.code || e.message}`);
  process.exit(1);
});
server.listen(config.port, config.host, () => {
  try {
    app.start();
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }
  log.info(`Liquidity Pull on http://${config.host}:${server.address().port} (${ctx.mode}). ${started}`);
});

// SIGTERM or SIGINT: stop timers, wait up to 10 s for running jobs, save pools, creators.json and state.json,
// remove server.pid, then exit. A hard exit after 20 s.
let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info(`${signal}: stopping`);
  server.close();
  server.closeIdleConnections?.();
  setTimeout(() => process.exit(1), 20_000).unref();
  try {
    const out = await app.stop();
    if (ctx.mode === 'live') log.info(`stopped: ${out.pools} pools saved, creators.json and state.json saved, server.pid removed`);
  } catch (e) {
    log.error('stop failed', e);
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
