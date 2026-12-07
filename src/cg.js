import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { sleep, utcDay } from './util.js';
import { isAddress } from './solana.js';

// Coingecko REST client. The key travels only in the request header.
// Every HTTP attempt costs one credit, errors and retries included, so calls are paced, counted per
// endpoint and capped per day.

const MAX_IN_FLIGHT = 3;
const MIN_GAP_MS = 250;

let inFlight = 0;
let lastStart = 0;
const waiters = [];

async function acquire() {
  while (inFlight >= MAX_IN_FLIGHT) await new Promise((r) => waiters.push(r));
  inFlight++;
  const startAt = Math.max(Date.now(), lastStart + MIN_GAP_MS);
  lastStart = startAt;
  await sleep(startAt - Date.now());
}

function release() {
  inFlight--;
  const next = waiters.shift();
  if (next) next();
}

// checkCalls: the address check's share of the calls, which has its own daily cap.
const fresh = (day) => ({ day, calls: 0, errors: 0, byEndpoint: {}, checkCalls: 0 });
const usage = { ...fresh(utcDay(Date.now())), lastCallAt: null, lastOkAt: null };

function roll() {
  const day = utcDay(Date.now());
  if (day > usage.day) Object.assign(usage, fresh(day));
}

// Today's count is saved in the data folder, so a restart does not reset the daily caps.
let usageFile = null;
export function saveUsage() {
  if (!usageFile) return false;
  try {
    fs.writeFileSync(`${usageFile}.tmp`, JSON.stringify(usage));
    fs.renameSync(`${usageFile}.tmp`, usageFile);
    return true;
  } catch {
    return false; // saved again in 30 s
  }
}

export function loadUsage(saved) {
  roll();
  if (saved?.day !== usage.day) return;
  for (const k of ['calls', 'errors', 'checkCalls']) if (Number.isFinite(saved[k])) usage[k] = saved[k];
  if (saved.byEndpoint && typeof saved.byEndpoint === 'object') {
    for (const [ep, n] of Object.entries(saved.byEndpoint)) if (Number.isFinite(n)) usage.byEndpoint[ep] = n;
  }
  for (const k of ['lastCallAt', 'lastOkAt']) if (Number.isFinite(saved[k])) usage[k] = saved[k];
}

export function keepUsage(dir) {
  usageFile = path.join(dir, 'usage.json');
  try {
    loadUsage(JSON.parse(fs.readFileSync(usageFile, 'utf8')));
  } catch {
    // Nothing saved yet today.
  }
  setInterval(saveUsage, 30_000).unref();
  process.on('exit', saveUsage);
}

export function usageToday() {
  roll();
  return {
    day: usage.day, calls: usage.calls, credits: usage.calls, errors: usage.errors, cap: config.maxCallsPerDay,
    byEndpoint: { ...usage.byEndpoint }, checkCalls: usage.checkCalls, checkCap: config.checkCallsPerDay,
    lastCallAt: usage.lastCallAt, lastOkAt: usage.lastOkAt,
  };
}

// The address check's daily credits, kept in usage.json as checkCalls. The checker takes one before
// each call it makes (check calls are never retried), so the count stays under its cap.
export const checkLedger = {
  get() {
    roll();
    return { day: usage.day, credits: usage.checkCalls };
  },
  set({ day, credits }) {
    roll();
    if (day === usage.day && Number.isFinite(credits)) usage.checkCalls = credits;
  },
};

export class ApiError extends Error {
  constructor(status, path) {
    super(`Coingecko API returned ${status} for ${path}`);
    this.name = 'ApiError';
    this.status = status;
  }
}

// Thrown before the request, so it costs no credit. The checker tells it apart by name.
export class BudgetError extends Error {
  constructor() {
    super('daily Coingecko call budget used up');
    this.name = 'BudgetError';
  }
}

const retryable = (status) => status === 429 || status >= 500;

// retries: extra attempts after a 429, a 5xx or a network error (each one a credit). endpoint: the
// name the attempts are counted under.
export async function cgGet(path, params = {}, { retries = 2, endpoint = path } = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const url = config.apiBase + path + (qs.size ? `?${qs}` : '');
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(1000 * 2 ** (attempt - 1));
    await acquire();
    roll();
    // Checked after the wait for a slot, so calls waiting together cannot pass the cap together.
    if (usage.calls >= config.maxCallsPerDay) {
      release();
      throw new BudgetError();
    }
    usage.calls++;
    usage.byEndpoint[endpoint] = (usage.byEndpoint[endpoint] ?? 0) + 1;
    usage.lastCallAt = Date.now();
    try {
      const res = await fetch(url, {
        headers: { 'x-cg-pro-api-key': config.apiKey, accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
        redirect: 'error', // never send the key header on to another host
      });
      if (res.ok) {
        const body = await res.json();
        usage.lastOkAt = Date.now();
        return body;
      }
      await res.body?.cancel().catch(() => {});
      usage.errors++;
      lastError = new ApiError(res.status, path);
      if (!retryable(res.status)) throw lastError;
    } catch (e) {
      if (e instanceof ApiError && !retryable(e.status)) throw e;
      if (!(e instanceof ApiError)) usage.errors++;
      lastError = e;
    } finally {
      release();
    }
  }
  throw lastError;
}

function addr(s) {
  if (!isAddress(s)) throw new Error('not a Solana address');
  return s;
}

// opts: { retries } for cgGet; the address check passes { retries: 0 }.
export const api = {
  megafilter: (params, opts = {}) => cgGet('/onchain/pools/megafilter', params, { ...opts, endpoint: 'megafilter' }),
  pools: (addresses, opts = {}) =>
    cgGet(`/onchain/networks/solana/pools/multi/${addresses.map(addr).join(',')}`, {
      include: 'base_token,quote_token',
      include_composition: true,
    }, { ...opts, endpoint: 'pools/multi' }),
  liquidityEvents: (pool, cursor, opts = {}) =>
    cgGet(`/onchain/networks/solana/pools/${addr(pool)}/liquidity_events`, { per_page: 50, cursor }, { ...opts, endpoint: 'liquidity_events' }),
  tokenPools: (mint, opts = {}) =>
    cgGet(`/onchain/networks/solana/tokens/${addr(mint)}/pools`, { include: 'base_token,quote_token,dex' }, { ...opts, endpoint: 'tokens/pools' }),
};
