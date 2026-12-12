// The attribution on every body, export and page, in the attribution guide's words: 'Powered by Coingecko
// API', with 'Coingecko API' linked to the URL.
export const ATTRIBUTION = Object.freeze({ text: 'Powered by Coingecko API', url: 'https://www.coingecko.com/en/api/' });
export const attributionLine = () => `${ATTRIBUTION.text} (${ATTRIBUTION.url})`;

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export const toNum = (x) => {
  if (x === null || x === undefined || x === '') return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};

export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

export function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// Run async jobs with at most `limit` in flight. Returns results in input order.
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
