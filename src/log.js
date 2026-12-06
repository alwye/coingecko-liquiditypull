import { config } from './config.js';

const MIN_PART = 4;

function decoded(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

// What must never reach a log line: the Coingecko key, and a keyed Solana RPC URL's userinfo, path and
// query values, each as written and decoded. Longest first, so a part inside another is not left half shown.
export function secretsFor({ apiKey = '', rpcUrl = '' } = {}) {
  const out = new Set();
  const add = (s) => {
    if (typeof s !== 'string' || s.length < MIN_PART) return;
    out.add(s);
    out.add(decoded(s));
    out.add(encodeURIComponent(decoded(s)));
  };
  if (apiKey && apiKey.length >= 8) add(apiKey);
  let url = null;
  try { url = rpcUrl ? new URL(rpcUrl) : null; } catch { url = null; }
  if (url) {
    add(url.username);
    add(url.password);
    if (url.pathname && url.pathname !== '/') {
      add(url.pathname);
      for (const part of url.pathname.split('/')) add(part);
    }
    for (const pair of url.search.slice(1).split('&')) add(pair.slice(pair.indexOf('=') + 1));
    for (const value of url.searchParams.values()) add(value);
  }
  return [...out].filter((s) => s.length >= MIN_PART).sort((a, b) => b.length - a.length);
}

let cached = null;
const secrets = () => (cached ??= secretsFor({ apiKey: config.apiKey, rpcUrl: config.solanaRpc }));

// Strip secrets from anything that is about to be printed.
export function redact(value, list = secrets()) {
  let s;
  if (value instanceof Error) s = `${value.name}: ${value.message}`;
  else if (typeof value === 'string') s = value;
  else {
    try { s = JSON.stringify(value) ?? String(value); } catch { s = String(value); }
  }
  for (const k of list) s = s.split(k).join('***');
  return s;
}

// Token names reach the log. Control and direction characters could fake lines or move the cursor.
const unprintable = (s) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function write(stream, level, args) {
  const line = `${new Date().toISOString()} ${level} ${args.map((a) => unprintable(redact(a))).join(' ')}`;
  stream.write(line + '\n');
}

export const log = {
  info: (...a) => write(process.stdout, 'info', a),
  warn: (...a) => write(process.stderr, 'warn', a),
  error: (...a) => write(process.stderr, 'error', a),
};
