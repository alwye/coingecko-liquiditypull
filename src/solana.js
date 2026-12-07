// Minimal Solana helpers: base58, PDAs, JSON-RPC in lanes and the two PumpSwap accounts we read.
import crypto from 'node:crypto';
import { config } from './config.js';
import { redact, secretsFor } from './log.js';
import { sleep as wait } from './util.js';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEX = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));

export function b58decode(s) {
  let n = 0n;
  for (const c of s) {
    const v = INDEX.get(c);
    if (v === undefined) throw new Error('bad base58');
    n = n * 58n + v;
  }
  const bytes = [];
  while (n > 0n) { bytes.push(Number(n & 0xffn)); n >>= 8n; }
  for (const c of s) { if (c !== '1') break; bytes.push(0); }
  return Buffer.from(bytes.reverse());
}

export function b58encode(buf) {
  let n = BigInt('0x' + (Buffer.from(buf).toString('hex') || '0'));
  let out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; out = '1' + out; }
  return out;
}

export const isAddress = (s) => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) && b58decode(s).length === 32;

// ed25519: is this 32-byte string a point on the curve? Wallets are; PDAs are not.
const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;
const mod = (a) => ((a % P) + P) % P;
function pow(b, e) {
  let r = 1n; b = mod(b);
  while (e > 0n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; e >>= 1n; }
  return r;
}
export function isOnCurve(bytes) {
  const b = Buffer.from(bytes);
  if (b.length !== 32) return false;
  const sign = b[31] >> 7;
  const yb = Buffer.from(b); yb[31] &= 0x7f;
  const y = BigInt('0x' + Buffer.from(yb).reverse().toString('hex'));
  if (y >= P) return false;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  const v3 = mod(v * v * v);
  let x = mod(u * v3 * pow(u * v3 * v3 * v, (P - 5n) / 8n));
  const vx2 = mod(v * x * x);
  if (vx2 === u) { /* root found */ }
  else if (vx2 === mod(-u)) x = mod(x * SQRT_M1);
  else return false;
  if (x === 0n && sign === 1) return false;
  return true;
}

export function findProgramAddress(seeds, programId) {
  const program = b58decode(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const h = crypto.createHash('sha256');
    for (const s of seeds) h.update(s);
    h.update(Buffer.from([bump])).update(program).update('ProgramDerivedAddress');
    const out = h.digest();
    if (!isOnCurve(out)) return { address: b58encode(out), bump };
  }
  throw new Error('no PDA');
}

// JSON-RPC in three lanes, each with its own queue and pacing, so a slow background read never holds up
// the watch. A call gives up its lane slot while it waits to retry.
export const LANES = Object.freeze({
  watch: { inFlight: 1, gapMs: 100 },
  bg: { inFlight: 1, gapMs: 250 },
  check: { inFlight: 3, gapMs: 100 },
});

const RETRY_MS = 1000;
const JITTER_MS = 500;
const TIMEOUT_MS = 15_000;

const rpcError = (message, extra) => Object.assign(new Error(message), extra);
const retryable = (e) => e.status === 429 || e.status >= 500 || e.network === true;
const counter = () => ({ calls: 0, requests: 0, http429: 0, errors: 0 });

// fetch refuses a URL with a user or password in it: they go in an Authorization header instead.
function endpoint(url) {
  try {
    const u = new URL(url);
    if (!u.username && !u.password) return { href: url, auth: null };
    const auth = `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`;
    u.username = '';
    u.password = '';
    return { href: u.href, auth };
  } catch {
    return { href: url, auth: null };
  }
}

export function createRpc({ url = config.solanaRpc, fetch = null, now = Date.now, sleep = wait, random = Math.random, lanes = LANES, timeoutMs = TIMEOUT_MS } = {}) {
  let id = 0;
  const since = now();
  const { href, auth } = endpoint(url);
  // Error texts can quote the URL (fetch does, and so do some providers): they keep none of its secret parts.
  const hidden = secretsFor({ rpcUrl: url });
  const clean = (s) => redact(String(s), hidden);
  const headers = { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) };
  const state = new Map(Object.entries(lanes).map(([name, l]) => [name, {
    name, inFlight: l.inFlight, gapMs: l.gapMs, active: 0, queue: [], nextStart: 0, ...counter(), lastErrorAt: null, lastError: null, methods: {},
  }]));

  const acquire = (L, first) => {
    if (L.active < L.inFlight) {
      L.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => (first ? L.queue.unshift(resolve) : L.queue.push(resolve)));
  };
  const release = (L) => {
    const next = L.queue.shift();
    if (next) next();
    else L.active--;
  };
  const bump = (L, method, key) => {
    L[key]++;
    (L.methods[method] ||= counter())[key]++;
  };

  // At least gapMs between the starts of two requests in a lane, retries included.
  async function pace(L) {
    const t = now();
    const at = Math.max(t, L.nextStart);
    L.nextStart = at + L.gapMs;
    if (at > t) await sleep(at - t);
  }

  async function send(L, method, params, ms) {
    bump(L, method, 'requests');
    let res;
    try {
      res = await (fetch ?? globalThis.fetch)(href, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(ms),
      });
    } catch (e) {
      const why = e?.name === 'TimeoutError' ? 'timed out' : e?.cause?.code || e?.message || 'network error';
      throw rpcError(`rpc ${method}: ${clean(why)}`, { network: true });
    }
    if (res.status === 429) bump(L, method, 'http429');
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw rpcError(`rpc ${method} HTTP ${res.status}`, { status: res.status });
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw rpcError(`rpc ${method}: unreadable reply`, { network: true });
    }
    if (body?.error) throw rpcError(`rpc ${method}: ${clean(body.error.message ?? 'error')}`, { code: body.error.code ?? null });
    return body?.result;
  }

  // Retries HTTP 429, 5xx and network errors with backoff (1, 2, 4 s plus jitter), out of its lane slot:
  // the calls waiting in the lane go ahead meanwhile. JSON-RPC errors are not retried. Callers that retry
  // themselves pass retries: 0. first: ahead of the calls waiting in the lane (the watch read, ahead of
  // the liquidity reads it triggered).
  async function rpc(method, params, { lane = 'bg', retries = 3, timeoutMs: ms = timeoutMs, first = false } = {}) {
    const L = state.get(lane);
    if (!L) throw new TypeError(`unknown rpc lane: ${lane}`);
    bump(L, method, 'calls');
    for (let attempt = 0; ; attempt++) {
      let backoff;
      await acquire(L, first);
      try {
        await pace(L);
        return await send(L, method, params, ms);
      } catch (e) {
        L.lastErrorAt = now();
        L.lastError = clean(e.message);
        if (!retryable(e) || attempt >= retries) {
          bump(L, method, 'errors');
          throw e;
        }
        backoff = RETRY_MS * 2 ** attempt + random() * JITTER_MS;
      } finally {
        release(L);
      }
      await sleep(backoff);
    }
  }

  // Per lane and method: calls, HTTP requests (retries included), 429 replies and failed calls.
  function stats() {
    const lanesOut = {};
    for (const L of state.values()) {
      lanesOut[L.name] = {
        calls: L.calls, requests: L.requests, http429: L.http429, errors: L.errors,
        inFlight: L.active, queued: L.queue.length, lastErrorAt: L.lastErrorAt, lastError: L.lastError,
        methods: structuredClone(L.methods),
      };
    }
    return { since, lanes: lanesOut };
  }

  return { rpc, stats };
}

const shared = createRpc();
export const rpc = shared.rpc;
export const rpcStats = shared.stats;

export async function accountData(address, { rpc: call = rpc, lane = 'bg' } = {}) {
  const r = await call('getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }], { lane });
  if (!r?.value) return null;
  return { owner: r.value.owner, data: Buffer.from(r.value.data[0], 'base64') };
}

export const PUMP_AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const PUMP_FEES = 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ';
const FEE_CONFIG_DISC = Buffer.from([143, 52, 146, 187, 219, 123, 76, 155]);
const POOL_DISC = Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]);

const u64 = (b, o) => Number(b.readBigUInt64LE(o));
const key = (b, o) => b58encode(b.subarray(o, o + 32));

function readFees(b, o) {
  return { lpBps: u64(b, o), protocolBps: u64(b, o + 8), creatorBps: u64(b, o + 16) };
}

// FeeConfig of the pump fees program for PumpSwap: flat fees for non-pump pools, tiers for pump pools.
export function decodeFeeConfig(b) {
  if (!b || b.length < 65 || !b.subarray(0, 8).equals(FEE_CONFIG_DISC)) throw new Error('not a FeeConfig account');
  let o = 8 + 1 + 32;
  const flat = readFees(b, o); o += 24;
  const tiers = [];
  const n = b.readUInt32LE(o); o += 4;
  for (let i = 0; i < n; i++) {
    const lo = b.readBigUInt64LE(o), hi = b.readBigUInt64LE(o + 8);
    tiers.push({ marketCapLamports: Number((hi << 64n) + lo), fees: readFees(b, o + 16) });
    o += 40;
  }
  return { flat, tiers };
}

export const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const poolAuthority = (mint) => findProgramAddress([Buffer.from('pool-authority'), b58decode(mint)], PUMP).address;

export function feeConfigAddress() {
  return findProgramAddress([Buffer.from('fee_config'), b58decode(PUMP_AMM)], PUMP_FEES).address;
}

export async function readFeeConfig(opts = {}) {
  const acc = await accountData(feeConfigAddress(), opts);
  if (!acc || acc.owner !== PUMP_FEES) throw new Error('fee config not found');
  return decodeFeeConfig(acc.data);
}

// PumpSwap Pool account. Fields appended over time read as 0 when the account is shorter.
export function decodePool(b) {
  if (!b || b.length < 211 || !b.subarray(0, 8).equals(POOL_DISC)) throw new Error('not a PumpSwap pool');
  const creator = key(b, 11);
  return {
    index: b.readUInt16LE(9),
    creator,
    baseMint: key(b, 43),
    quoteMint: key(b, 75),
    lpMint: key(b, 107),
    baseVault: key(b, 139),
    quoteVault: key(b, 171),
    lpSupply: u64(b, 203),
    coinCreator: b.length >= 243 ? key(b, 211) : null,
    creatorFeeBps: b.length >= 269 ? u64(b, 261) : 0,
    // A pool made by pump.fun's migration has the pump program's pool-authority address for its mint as creator.
    canonical: creator === poolAuthority(key(b, 43)),
  };
}

export async function readPool(address, opts = {}) {
  const acc = await accountData(address, opts);
  if (!acc) return null;
  if (acc.owner !== PUMP_AMM) throw new Error('not owned by PumpSwap');
  return decodePool(acc.data);
}

export const WSOL = 'So11111111111111111111111111111111111111112';

export const solVault = (pool) => (pool.baseMint === WSOL ? pool.baseVault : pool.quoteMint === WSOL ? pool.quoteVault : null);

// SOL balances of many vaults in one call (up to 100). Map of vault -> SOL, missing on failure.
// The raw amount over its decimals, as the watch reads it.
export async function solBalances(vaults, { rpc: call = rpc, lane = 'bg' } = {}) {
  const out = new Map();
  for (let i = 0; i < vaults.length; i += 100) {
    const part = vaults.slice(i, i + 100);
    const r = await call('getMultipleAccounts', [part, { encoding: 'jsonParsed', commitment: 'confirmed' }], { lane });
    part.forEach((v, k) => {
      const acc = r?.value?.[k];
      if (acc === null) return out.set(v, 0); // closed account: nothing left
      const info = acc?.data?.parsed?.info;
      const t = info?.tokenAmount;
      const n = /^\d+$/.test(t?.amount ?? '') && Number.isInteger(t.decimals) ? Number(t.amount) / 10 ** t.decimals : NaN;
      if (info?.mint === WSOL && Number.isFinite(n)) out.set(v, n);
    });
  }
  return out;
}

// Version 1: pump.fun migrations are version-1 transactions, refused to a client that allows only 0.
export async function transaction(signature, { rpc: call = rpc, lane = 'bg' } = {}) {
  return call('getTransaction', [signature, { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }], { lane });
}
