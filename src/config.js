import fs from 'node:fs';

// Load .env (or the file named by ENV_FILE) without overriding variables already set.
const envFile = process.env.ENV_FILE || '.env';
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

function num(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}

export const config = {
  apiKey: process.env.COINGECKO_API_KEY || '',
  apiBase: process.env.COINGECKO_API_BASE || 'https://pro-api.coingecko.com/api/v3',
  solanaRpc: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  host: process.env.HOST || '127.0.0.1',
  port: num('PORT', 3000),
  dataDir: process.env.DATA_DIR || 'data',
  // The site's public address, for the share tags (og:url, og:image). Unset: each request's Host header.
  publicUrl: process.env.PUBLIC_URL || '',

  // How often to look for new pools, re-check the ones we follow, read them on Solana and log new pools.
  scanMinutes: num('SCAN_MINUTES', 10),
  trackMinutes: num('TRACK_MINUTES', 5),
  watchSeconds: num('WATCH_SECONDS', 10),
  newPoolsMinutes: num('NEWPOOLS_MINUTES', 5),
  // Stop following a pool this long after we flagged it, unless it drained first.
  followHours: num('FOLLOW_HOURS', 48),

  // Scan floors (megafilter)
  minReserveUsd: num('MIN_RESERVE_USD', 20000),
  minVolume24hUsd: num('MIN_VOLUME_24H_USD', 150000),
  maxAgeHours: num('MAX_AGE_HOURS', 72),
  scanPages: num('SCAN_PAGES', 3),

  // Flag rules
  minTurnoverPerDay: num('MIN_TURNOVER_PER_DAY', 20),
  minBuyerSellerRatio: num('MIN_BUYER_SELLER_RATIO', 20),
  minTradesPerWallet: num('MIN_TRADES_PER_WALLET', 25),

  // Credit guard: stop REST calls for the rest of the UTC day past this many.
  maxCallsPerDay: num('MAX_CALLS_PER_DAY', 4000),
  // The address check: Coingecko calls a day and checks per IP address per 10 min.
  checkCallsPerDay: num('CHECK_CALLS_PER_DAY', 500),
  checksPerIp: num('CHECKS_PER_IP', 20),
};

export function assertConfig() {
  if (!config.apiKey) {
    throw new Error('COINGECKO_API_KEY is not set. Copy .env.example to .env and add your key.');
  }
}
