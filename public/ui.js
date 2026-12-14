// Shared pieces for every page: DOM helpers, formats, links, the page shell (replay banner, top bar,
// check row, footer), tables that fold on phones, the sparkline, the time-series chart, the copy button
// and fetchJson. The CSP allows no inline script or style: build the DOM with createElement and
// textContent only. Every string from the API (token symbols above all) is anyone's text.

// As the attribution guide writes it: 'Powered by Coingecko API', with 'Coingecko API' linked.
import { icon } from '/icons.js';

export const ATTRIBUTION = Object.freeze({ text: 'Powered by Coingecko API', url: 'https://www.coingecko.com/en/api/' });
// The source code, and the README's 'Run it' section (how to run a replay or a live server with a key).
export const SOURCE = Object.freeze({ url: 'https://github.com/alwye/coingecko-liquiditypull', runIt: 'https://github.com/alwye/coingecko-liquiditypull#run-it', tradeTest: 'https://github.com/alwye/coingecko-liquiditypull#can-you-trade-them' });
const ATTRIBUTION_LINKED = 'Coingecko API';
export const PHONE = '(max-width: 680px)';
export const DASH = '–';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const DELAYED_MS = 60_000; // the status line turns amber when the last Solana read is older than this
const COPIED_MS = 2000;
const CHECK_NOTE = "Reads who holds the pool's liquidity on Solana, what that wallet did with its other pools, and whether the pool would be spotted now. Not advice.";
// In replay nothing is read now: the check answers from the recording only.
const BOARD_REPLAY_NOTE = 'This replay can check only pools from the recording.';
const REPLAY_CHECK_NOTE = 'Replay: only the pools in the recording, their tokens and their creators can be checked. Not advice.';

const finite = (x) => typeof x === 'number' && Number.isFinite(x);

// ---------------------------------------------------------------- DOM

// el('p', 'muted', 'text', node, ['more', 'kids']) or el('a', { href, class, title, data: {}, on: {} }, ...).
// Strings become text nodes. null, undefined, false and '' children are skipped. There is no style
// option: the CSP blocks style attributes (set element.style properties from JS instead).
export function el(tag, opts, ...kids) {
  const node = document.createElement(tag);
  setup(node, opts);
  add(node, kids);
  return node;
}

// An SVG element with presentation attributes: svg('path', { d, class: 'line' }).
export function svg(tag, attrs, ...kids) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v !== null && v !== undefined && v !== false) node.setAttribute(k, String(v));
  }
  add(node, kids);
  return node;
}

function setup(node, opts) {
  if (opts === null || opts === undefined) return;
  if (typeof opts === 'string') {
    if (opts) node.className = opts;
    return;
  }
  for (const [k, v] of Object.entries(opts)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'on') for (const [type, fn] of Object.entries(v)) node.addEventListener(type, fn);
    else if (k === 'data') {
      for (const [dk, dv] of Object.entries(v)) if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
    } else if (k === 'style') throw new Error('el: no style attribute under this CSP; set element.style properties');
    else node.setAttribute(k, v === true ? '' : String(v));
  }
}

function add(node, kids) {
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false || kid === '') continue;
    node.append(kid instanceof Node ? kid : String(kid));
  }
}

// Parts with ' · ' between them; empty parts are dropped, and a part that is an array stays whole.
// Returns an array for el().
export function join(parts, sep = ' · ') {
  const out = [];
  for (const p of parts) {
    if (p === null || p === undefined || p === false || p === '' || (Array.isArray(p) && !p.length)) continue;
    if (out.length) out.push(sep);
    out.push(p);
  }
  return out;
}

// One plain line for loading, empty and error states.
export function stateLine(text, { error = false } = {}) {
  return el('p', { class: error ? 'state state-error' : 'state', role: error ? 'alert' : 'status' }, text);
}

// document.title: setTitle('Track record') gives 'Track record · Liquidity Pull'; setTitle() gives 'Liquidity Pull'.
export function setTitle(...parts) {
  document.title = [...parts.filter(Boolean), 'Liquidity Pull'].join(' · ');
}

// ---------------------------------------------------------------- numbers

export function int(n) {
  return finite(n) ? Math.round(n).toLocaleString('en') : DASH;
}

// Turnover as the server words it: 1 decimal under 10, else a whole number. '26' in '26x liquidity a day'.
export function times(x) {
  if (!finite(x)) return DASH;
  return x < 9.95 ? x.toFixed(1) : int(x);
}

// '$950', '$83.8k', '$1.76M'. Negative amounts get a minus sign.
export function usd(x) {
  if (!finite(x)) return DASH;
  const sign = x < 0 ? '−' : '';
  const a = Math.abs(x);
  const scaled = (v, digits, unit) => `${sign}$${v.toFixed(digits).replace(/\.0+$|(\.\d*?)0+$/, '$1')}${unit}`;
  if (a >= 1e9 || Number((a / 1e6).toFixed(2)) >= 1000) return scaled(a / 1e9, 2, 'B');
  if (a >= 1e6 || Number((a / 1e3).toFixed(a < 1e5 ? 1 : 0)) >= 1000) return scaled(a / 1e6, 2, 'M');
  if (a >= 1e3 || Math.round(a) >= 1000) return scaled(a / 1e3, a < 1e5 ? 1 : 0, 'k');
  return `${sign}$${Math.round(a)}`;
}

// A no-break space between a number and its unit, so a wrapped line never leaves the unit alone.
export const NBSP = '\u00a0';

// '0 SOL', 'under 0.01 SOL', '4.27 SOL', '291.4 SOL', '1,092 SOL'. unit=false leaves out ' SOL'.
export function sol(x, unit = true) {
  if (!finite(x)) return DASH;
  const u = unit ? `${NBSP}SOL` : '';
  if (x === 0) return `0${u}`;
  if (x < 0.01) return `under 0.01${u}`;
  if (x < 9.995) return `${x.toFixed(2)}${u}`; // 9.996 is '10', not '10.00'
  if (x < 999.95) return `${x.toFixed(1).replace(/\.0$/, '')}${u}`;
  return `${int(x)}${u}`;
}

// A chart's y label: the value with the digits it needs and no unit. The labels are 1, 2, 2.5 or 5 times a
// power of ten, their halves and 0, so 3 significant digits keep them exact: '0.005', '0.0025', '1,250'.
export function axisNum(x) {
  if (!finite(x)) return DASH;
  return Number(x.toPrecision(3)).toLocaleString('en', { maximumFractionDigits: 12 });
}

// A fraction as a percent that never rounds up to 100% or down to 0%: 0.382 → '38%', 0.004 → 'under 1%'.
export function percent(x) {
  if (!finite(x)) return DASH;
  if (x >= 1) return '100%';
  if (x >= 0.99) return `${(Math.floor(x * 1000 + 1e-9) / 10).toFixed(1)}%`;
  if (x >= 0.01) return `${Math.round(x * 100)}%`;
  return x > 0 ? 'under 1%' : '0%';
}

// A value already in percent, with its sign: 12.5 → '+12.5%', -100 → '−100%'.
export function signedPct(p) {
  if (!finite(p)) return DASH;
  const text = Math.abs(p).toFixed(1).replace(/\.0$/, '');
  if (Number(text) === 0) return '0%';
  return `${p > 0 ? '+' : '−'}${text}%`;
}

// A value already in percent, no sign: 45.3 → '45.3%'.
export function pctValue(p) {
  return finite(p) ? `${Math.abs(p).toFixed(1).replace(/\.0$/, '')}%` : DASH;
}

// A rate as 'N in 10' that never says 0 or 10 when it is neither: 0.392 → '4 in 10', 0.03 → 'under 1 in 10'.
export function inTen(rate) {
  if (!finite(rate)) return DASH;
  const k = Math.round(rate * 10);
  if (k === 0 && rate > 0) return 'under 1 in 10';
  if (k === 10 && rate < 1) return 'over 9 in 10';
  return `${k} in 10`;
}

export const plural = (n, one, many = `${one}s`) => (n === 1 ? one : many);

// ---------------------------------------------------------------- times (always UTC)

// The server's clock: live, the browser clock plus the offset seen in the last API reply; in replay, frozen
// at the end of the recording. Relative times ('4 min ago') count from clock.now().
export const clock = {
  offset: 0,
  frozen: null,
  set(serverNow, mode) {
    if (!finite(serverNow)) return;
    if (mode === 'replay') this.frozen = serverNow;
    else {
      this.frozen = null;
      this.offset = serverNow - Date.now();
    }
  },
  now() {
    return this.frozen ?? Date.now() + this.offset;
  },
};

const pad2 = (n) => String(n).padStart(2, '0');
export const sameUtcDay = (a, b) => Math.floor(a / DAY) === Math.floor(b / DAY);

// '6 Dec', or '6 Dec 2026' with year.
export function utcDay(ms, { year = false } = {}) {
  if (!finite(ms)) return DASH;
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year ? ` ${d.getUTCFullYear()}` : ''}`;
}

// '10:47' or '10:47:09'.
export function utcClock(ms, seconds = false) {
  if (!finite(ms)) return DASH;
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}${seconds ? `:${pad2(d.getUTCSeconds())}` : ''}`;
}

// '10:47 UTC'; '5 Dec 10:47 UTC' when the UTC day is not today's (day: 'auto'), or always/never.
// utc: false leaves out ' UTC' (for a column headed '(UTC)').
export function utcTime(ms, { seconds = false, utc = true, day = 'auto', year = false, now = clock.now() } = {}) {
  if (!finite(ms)) return DASH;
  const showDay = day === 'always' || (day === 'auto' && !sameUtcDay(ms, now));
  return `${showDay ? `${utcDay(ms, { year })} ` : ''}${utcClock(ms, seconds)}${utc ? ' UTC' : ''}`;
}

// '6 Dec 04:52 to 6 Dec 23:30 UTC'.
export function utcSpan(from, to) {
  return `${utcDay(from)} ${utcClock(from)} to ${utcDay(to)} ${utcClock(to)} UTC`;
}

// '42 s', '4 min', '5.3 h', '2.1 days'.
export function duration(ms) {
  if (!finite(ms)) return DASH;
  const s = Math.abs(ms) / SEC;
  if (s < 59.5) return `${Math.round(s)}${NBSP}s`;
  const m = s / 60;
  if (m < 89.5) return `${Math.round(m)}${NBSP}min`;
  const h = m / 60;
  if (h < 47.95) return `${h.toFixed(1)}${NBSP}h`;
  return `${(h / 24).toFixed(1)}${NBSP}days`;
}

// '4 min ago', counted from the server's clock.
export function ago(ms, now = clock.now()) {
  return finite(ms) ? `${duration(Math.max(0, now - ms))} ago` : DASH;
}

// A span that keeps its relative time current: agoSpan(t) → '4 min ago'; agoSpan(t, { suffix: ' old',
// prefix: 'pool ' }) → 'pool 23 min old'. The shell's clock rewrites every one every 5 s.
export function agoSpan(ms, { prefix = '', suffix = ' ago', cls = '' } = {}) {
  if (!finite(ms)) return el('span', cls || null, DASH);
  const s = el('span', { class: `ago${cls ? ` ${cls}` : ''}`, data: { at: ms, prefix, suffix } });
  s.textContent = agoText(s);
  return s;
}
const agoText = (s) => `${s.dataset.prefix}${duration(Math.max(0, clock.now() - Number(s.dataset.at)))}${s.dataset.suffix}`;

function tickAgo() {
  for (const s of document.querySelectorAll('span.ago[data-at]')) {
    const t = agoText(s);
    if (s.textContent !== t) s.textContent = t;
  }
}

// ---------------------------------------------------------------- addresses and links

// 'F7aZ…EMHy'.
export function short(a) {
  const s = String(a ?? '');
  return s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s;
}

const B58_DIGITS = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const B58_RUNS = /[1-9A-HJ-NP-Za-km-z]+/g;
const MAX_PASTE = 300;

// The server's test (src/solana.js isAddress): 32 to 44 base58 characters that decode to 32 bytes.
export function isAddress(s) {
  if (typeof s !== 'string' || !ADDRESS.test(s)) return false;
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58_DIGITS.indexOf(c));
  let bytes = 0;
  for (; n > 0n; n >>= 8n) bytes++;
  for (const c of s) {
    if (c !== '1') break;
    bytes++;
  }
  return bytes === 32;
}

// The addresses in a pasted text or URL: whole base58 runs that are addresses, each once. A run longer
// than 44 characters is not cut down to one: it is no address at all.
export function addressesIn(text) {
  const t = String(text ?? '').trim();
  if (isAddress(t)) return [t];
  if (t.length > MAX_PASTE) return [];
  return [...new Set((t.match(B58_RUNS) ?? []).filter(isAddress))];
}

// The one address in a pasted text: the text itself, or the only address inside a URL. Null if none or several.
export function addressFrom(text) {
  const found = addressesIn(text);
  return found.length === 1 ? found[0] : null;
}

export const checkHref = (address) => `/check/${encodeURIComponent(address)}`;
export const solscanUrl = (kind, id) => {
  if (!['tx', 'account', 'token'].includes(kind)) throw new Error(`solscanUrl: unknown kind ${kind}`);
  return `https://solscan.io/${kind}/${encodeURIComponent(id)}`;
};
export const geckoUrl = (pool) => `https://www.geckoterminal.com/solana/pools/${encodeURIComponent(pool)}`;

// A link inside the site ('/record', '/check/…', '/api/…').
export function link(href, text, opts = {}) {
  if (typeof href !== 'string' || !href.startsWith('/') || href.startsWith('//')) throw new Error('link: a path inside the site');
  return el('a', { ...opts, href }, text);
}

// The links out: Solscan, GeckoTerminal, the Coingecko API page, and the source code and two README sections.
export function outAllowed(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && (u.hostname === 'solscan.io' || u.hostname === 'www.geckoterminal.com' || [ATTRIBUTION.url, SOURCE.url, SOURCE.runIt, SOURCE.tradeTest, `${SOURCE.url}/blob/main/docs/METHOD.md`].includes(u.href));
}

// A link out (outAllowed only). Opens a new tab without a referrer.
export function outLink(url, text, opts = {}) {
  const u = new URL(url);
  if (!outAllowed(u.href)) throw new Error(`outLink: not an allowed site: ${u.origin}`);
  return el('a', { ...opts, href: u.href, target: '_blank', rel: 'noopener noreferrer' }, text);
}

// A link out shown as the site's own icon (public/<site>.png). The label is what a screen reader says and
// the tooltip shows.
const SITE_NAMES = Object.freeze({ solscan: 'Solscan', geckoterminal: 'GeckoTerminal' });
export function siteIcon(site, { size = 18 } = {}) {
  if (!SITE_NAMES[site]) throw new Error(`siteIcon: unknown site ${site}`);
  return el('img', { src: `/${site}.png`, alt: '', width: size, height: size, class: 'site-ico', decoding: 'async' });
}
export function iconLink(url, site, label, opts = {}) {
  const { class: cls, ...rest } = opts;
  return outLink(url, siteIcon(site), { ...rest, class: `ico-link${cls ? ` ${cls}` : ''}`, 'aria-label': label, title: rest.title ?? label });
}

// With no text: the site's icon. With text (a short address): the text.
export const solscanLink = (kind, id, text = null, opts = {}) => (text === null
  ? iconLink(solscanUrl(kind, id), 'solscan', opts.title || 'On Solscan', opts)
  : outLink(solscanUrl(kind, id), text, opts));
export const geckoLink = (pool, text = null, opts = {}) => (text === null
  ? iconLink(geckoUrl(pool), 'geckoterminal', opts.title || 'On GeckoTerminal', opts)
  : outLink(geckoUrl(pool), text, opts));

// 'Powered by Coingecko API', with 'Coingecko API' linked to the API page.
export function attribution(opts = {}) {
  const lead = ATTRIBUTION.text.slice(0, ATTRIBUTION.text.length - ATTRIBUTION_LINKED.length);
  return el('span', { class: `attr${opts.class ? ` ${opts.class}` : ''}` }, lead, outLink(ATTRIBUTION.url, ATTRIBUTION_LINKED));
}

// The line under a data section: caption('SOL and LP read on Solana') → 'Powered by Coingecko API · SOL and LP read on Solana'.
export function caption(...rest) {
  const items = rest.filter((p) => !(p === null || p === undefined || p === false || p === '' || (Array.isArray(p) && !p.length)));
  return el('p', 'caption', el('span', 'cap-i', attribution()), ...items.map((p) => el('span', 'cap-i', p)));
}

// For a section whose data comes only from Solana.
export function solanaCaption(text = 'Read on Solana') {
  return el('p', 'caption', text);
}

// A source line with no attribution, for a panel inside a section whose own caption carries it: the
// attribution guide asks not to repeat it within one section.
export function sourceCaption(text) {
  return el('p', 'caption', text);
}

// ---------------------------------------------------------------- copy

const copiedAt = new Map(); // value → when it was copied, so a redrawn button keeps 'Copied' for its 2 s

let live; // one polite live region for 'Copied' and other short notes
export function announce(text) {
  if (!live) {
    live = el('div', { class: 'vh', 'aria-live': 'polite' });
    document.body.append(live);
  }
  live.textContent = '';
  setTimeout(() => (live.textContent = text), 50);
}

export async function writeClipboard(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the old way
  }
  const back = document.activeElement;
  try {
    const ta = el('textarea', { class: 'vh', readonly: true, 'aria-hidden': 'true', tabindex: '-1' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  } finally {
    if (back instanceof HTMLElement) back.focus({ preventScroll: true });
  }
}

function copyIcon() {
  return svg('svg', { class: 'copy-icon', viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false' },
    svg('rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3 }),
    svg('path', { d: 'M10.5 3.5v-1a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h1', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3 }));
}

// A 44x44 button that copies the full value and shows 'Copied' for 2 s. what names the value for screen
// readers ('mint', 'pool address', 'wallet').
export function copyButton(value, { what = 'address' } = {}) {
  const b = el('button', { type: 'button', class: 'copy', title: `Copy ${what} ${value}`, 'aria-label': `Copy ${what} ${value}`, data: { focus: `copy:${value}` } },
    copyIcon(), el('span', { class: 'copy-done', 'aria-hidden': 'true' }, 'Copied'));
  let timer;
  const show = (ms, text = 'Copied') => {
    b.lastChild.textContent = text;
    b.classList.add('is-done');
    clearTimeout(timer);
    timer = setTimeout(() => b.classList.remove('is-done'), ms);
  };
  const since = Date.now() - (copiedAt.get(value) ?? -Infinity);
  if (since < COPIED_MS) show(COPIED_MS - since);
  b.addEventListener('click', async () => {
    if (await writeClipboard(value)) {
      copiedAt.set(value, Date.now());
      show(COPIED_MS);
      announce('Copied');
    } else {
      show(COPIED_MS, 'Failed');
      announce('Copy failed');
    }
  });
  return b;
}

// 'F7aZ…EMHy' in mono with the full value in its title, and a copy button.
export function addr(value, { what = 'address', copy = true, cls = '' } = {}) {
  if (!value) return el('span', 'muted', DASH);
  const text = el('span', { class: `addr${cls ? ` ${cls}` : ''}`, title: value }, short(value));
  return copy ? el('span', 'addr-copy', text, copyButton(value, { what })) : text;
}

// ---------------------------------------------------------------- fetch

export class ApiError extends Error {
  constructor(message, { status = 0, retryAfter = null, body = null, kind = 'http' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status; // 0 for a network error or a timeout
    this.retryAfter = retryAfter; // seconds, from the retry-after header, or null
    this.body = body; // the parsed JSON body of an error reply, or null
    this.kind = kind; // 'network', 'timeout', 'http' or 'parse'
  }
}

function retryAfterSeconds(h) {
  if (!h) return null;
  if (/^\d+$/.test(h.trim())) return Number(h.trim());
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, Math.round((t - Date.now()) / SEC)) : null;
}

const asSentence = (s) => {
  const t = String(s).trim();
  if (!t) return t;
  const u = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(u) ? u : `${u}.`;
};

// GET a JSON body. Resolves to the parsed body on 2xx. Throws ApiError otherwise: a network error or a
// timeout (status 0), or a 4xx/5xx with the body's error line as the message and retry-after in seconds.
// An AbortError from opts.signal is passed through as is.
export async function fetchJson(url, { signal, timeoutMs = 15_000 } = {}) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    let res;
    try {
      res = await fetch(url, { signal: ctrl.signal, cache: 'no-store', headers: { accept: 'application/json' } });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw timedOut
        ? new ApiError('The server did not answer in time.', { kind: 'timeout' })
        : new ApiError('Could not reach the server.', { kind: 'network' });
    }
    const retryAfter = retryAfterSeconds(res.headers.get('retry-after'));
    let body = null;
    try {
      body = await res.json();
    } catch (e) {
      if (signal?.aborted) throw e;
      if (timedOut) throw new ApiError('The server did not answer in time.', { status: res.status, kind: 'timeout' });
    }
    if (!res.ok) {
      const line = typeof body?.error === 'string' && body.error.trim() ? asSentence(body.error) : `The server answered ${res.status}.`;
      throw new ApiError(line, { status: res.status, retryAfter, body, kind: 'http' });
    }
    if (body === null || typeof body !== 'object') throw new ApiError('The server sent a reply that could not be read.', { status: res.status, kind: 'parse' });
    return body;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// ---------------------------------------------------------------- tables

// table({ columns, rows, key, href, fold, label, empty, rowClass, className }) → { el, table, update(rows) }
// columns: [{ label, cell(row) → node | string | array, num, cls, line, end, phoneLabel }]
//   num: right-aligned mono. cls: classes for the th and td.
//   fold 'labels' (default): on phones each row is a block of 'label  value' lines.
//   fold 'lines': on phones each row is a block of up to 3 lines; a column's line is 1, 2 or 3 (0 hides
//   it), end pushes it to the right of its line, and phoneLabel (true for the column label, or a string)
//   puts a muted label before its value.
// key(row): a stable id, so update() keeps rows whose data did not change (focus and text selection stay).
// href(row): the row opens this path on click; put a real link in the row for keyboards.
export function table({ columns, rows = [], key = null, href = null, fold = 'labels', label = null, empty = 'None.', rowClass = null, className = '' }) {
  const lines = Math.max(1, ...columns.map((c) => c.line ?? 1));
  const t = el('table', { class: `tbl fold-${fold}${fold === 'lines' ? ` lines-${lines}` : ''}${className ? ` ${className}` : ''}`, role: 'table', 'aria-label': label });
  const cellCls = (c) => [c.num ? 'num' : '', c.cls || '', fold === 'lines' ? `ln-${c.line ?? 1}` : '', c.end ? 'ln-end' : '', c.phoneLabel ? 'ph-lbl' : ''].filter(Boolean).join(' ');
  t.append(el('thead', { role: 'rowgroup' }, el('tr', { role: 'row' }, columns.map((c) => el('th', { scope: 'col', role: 'columnheader', class: cellCls(c) || null }, c.label)))));
  const body = el('tbody', { role: 'rowgroup' });
  t.append(body);
  const none = el('p', { class: 'state tbl-empty', hidden: true }, empty);
  const wrap = el('div', 'tbl-wrap', t, none);
  const keyOf = (r, i) => (key ? String(key(r)) : `#${i}`);
  // The UTC day is part of a row's signature: after midnight, times from yesterday gain their '6 Dec'.
  const sigOf = (r) => `${sig(r)}|${rowClass?.(r) || ''}|${Math.floor(clock.now() / DAY)}`;

  function build(r, i) {
    const tr = el('tr', { role: 'row', data: { key: keyOf(r, i) } });
    const extra = rowClass?.(r);
    if (extra) tr.className = extra;
    const to = href?.(r);
    if (to) {
      tr.dataset.href = to;
      tr.classList.add('row-link');
    }
    for (const c of columns) {
      const lbl = typeof c.phoneLabel === 'string' ? c.phoneLabel : c.label;
      const td = el('td', { role: 'cell', class: cellCls(c) || null, data: { label: lbl } });
      const v = c.cell(r);
      const none = v === null || v === undefined || v === '' || (Array.isArray(v) && !v.some((x) => x !== null && x !== undefined && x !== ''));
      if (none) td.classList.add('is-empty'); // shows a dash; a folded row leaves it out
      td.append(el('div', 'cv', none ? DASH : v));
      tr.append(td);
    }
    tr._sig = sigOf(r);
    return tr;
  }

  function update(next) {
    const list = Array.isArray(next) ? next : [];
    none.hidden = list.length > 0;
    t.hidden = list.length === 0;
    const old = new Map([...body.children].map((tr) => [tr.dataset.key, tr]));
    const used = new Set();
    const focus = focusOf(body);
    const want = list.map((r, i) => {
      const prev = old.get(keyOf(r, i));
      const keep = prev && !used.has(prev) && prev._sig === sigOf(r) ? prev : build(r, i);
      used.add(keep);
      return keep;
    });
    // Patch in place: rows that stay are not moved, so focus and selection inside them survive.
    want.forEach((tr, i) => {
      if (body.children[i] !== tr) body.insertBefore(tr, body.children[i] ?? null);
    });
    while (body.children.length > want.length) body.lastElementChild.remove();
    restoreFocus(body, focus);
  }

  body.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-href]');
    if (!tr || e.target.closest('a, button, input, select, textarea, label, summary')) return;
    if (String(window.getSelection?.() ?? '')) return; // selecting text, not opening the row
    if (e.metaKey || e.ctrlKey) window.open(tr.dataset.href, '_blank', 'noopener');
    else location.assign(tr.dataset.href);
  });

  update(rows);
  return { el: wrap, table: t, update };
}

const sig = (r) => {
  try {
    return JSON.stringify(r);
  } catch {
    return String(Math.random());
  }
};

// Which row and which control had the focus, to give it back after a redraw.
function focusOf(scope) {
  const a = document.activeElement;
  if (!a || !scope.contains(a)) return null;
  const tr = a.closest('tr[data-key]');
  if (!tr) return null;
  return { key: tr.dataset.key, focus: a.dataset.focus ?? null, tag: a.tagName, index: [...tr.querySelectorAll('a, button')].indexOf(a) };
}

function restoreFocus(scope, f) {
  if (!f || scope.contains(document.activeElement)) return;
  const tr = [...scope.children].find((x) => x.dataset.key === f.key);
  if (!tr) return;
  const target = (f.focus && [...tr.querySelectorAll('[data-focus]')].find((x) => x.dataset.focus === f.focus)) || tr.querySelectorAll('a, button')[f.index];
  target?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- sparkline

// An inline SVG line of [time, value] points, 120x28 by default, from zero (zero: true) to the top value,
// so a drop to half reads as half. max raises the top (the SOL at the flag, say), so a series that was
// near zero all along sits at the bottom. Fewer than 2 points draw a dashed grey line.
export function sparkline(points, { width = 120, height = 28, zero = true, max = null, label = '', area = false } = {}) {
  const pts = cleanPoints(points);
  const s = svg('svg', { class: 'spark', width, height, viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label || 'No reads yet', focusable: 'false' });
  if (label) s.append(svg('title', null, label));
  if (pts.length < 2) {
    s.append(svg('line', { x1: 0, y1: height - 2, x2: width, y2: height - 2, class: 'spark-none' }));
    return s;
  }
  const t0 = pts[0][0];
  const t1 = pts.at(-1)[0];
  const vals = pts.map((p) => p[1]);
  const hi = Math.max(...vals, finite(max) ? max : -Infinity);
  const lo = zero ? Math.min(0, ...vals) : Math.min(...vals);
  const pad = 2;
  const x = (t) => (t1 === t0 ? width / 2 : pad + ((t - t0) / (t1 - t0)) * (width - 2 * pad));
  const y = (v) => (hi === lo ? height / 2 : height - pad - ((v - lo) / (hi - lo)) * (height - 2 * pad));
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`).join(' ');
  // area: the space under the line filled down to the scale's floor, so a level reads as a level.
  if (area) s.append(svg('path', { d: `${d} L${x(t1).toFixed(1)} ${height - pad} L${x(t0).toFixed(1)} ${height - pad} Z`, class: 'spark-area' }));
  s.append(svg('path', { d, class: 'spark-line', fill: 'none', 'vector-effect': 'non-scaling-stroke' }));
  return s;
}

function cleanPoints(points) {
  return (Array.isArray(points) ? points : [])
    .filter((p) => Array.isArray(p) && finite(p[0]) && finite(p[1]))
    .sort((a, b) => a[0] - b[0]);
}

// ---------------------------------------------------------------- time-series chart

const NICE_STEPS = [1, 2, 2.5, 5, 10];
function niceTop(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return (NICE_STEPS.find((s) => s * p >= v) ?? 10) * p;
}

const TIME_STEPS = [10 * SEC, 30 * SEC, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY];
function timeTicks(t0, t1, px) {
  const most = Math.max(2, Math.floor(px / 72));
  const step = TIME_STEPS.find((s) => (t1 - t0) / s <= most) ?? DAY;
  const out = [];
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) out.push(t);
  return { ticks: out, seconds: step < MIN };
}

// The labels along the top of a chart: each item { x, text } goes right of its line, or left of it when the
// right side is taken or off the chart; with no room on either side it is not drawn (the readout still
// names it on hover). Items are placed in order, so the first ones win. taken: [from, to] spans already
// used on that line (the unit's label). Widths are estimated at charW px a character. Pure.
export function placeLabels(items, { width, taken = [], charW = 6.7, pad = 4, gap = 6 } = {}) {
  const used = taken.map(([a, b]) => [a, b]);
  const free = (a, b) => a >= 0 && b <= width && used.every(([x0, x1]) => b + gap <= x0 || a >= x1 + gap);
  const out = [];
  for (const it of items) {
    const w = charW * String(it.text).length;
    const right = [it.x + pad, it.x + pad + w];
    const left = [it.x - pad - w, it.x - pad];
    const at = free(...right) ? 'start' : free(...left) ? 'end' : null;
    if (!at) continue;
    used.push(at === 'start' ? right : left);
    out.push({ ...it, x: at === 'start' ? it.x + pad : it.x - pad, anchor: at });
  }
  return out;
}

// chart(points, opts) → a <div class="chart"> that draws [time, value] points as a line on a UTC axis and
// redraws itself to its width. Hover, tap or the arrow keys show a point's time and value in the line
// above the chart. opts:
//   height 220 (phoneHeight 160 under 680 px); value(v) → readout text (default sol); axis(v) → y tick text
//   (default axisNum); unit: a word under the y labels ('SOL'); zero: y from 0 (default true); minTop: the
//   lowest top of the y axis (0.01 for SOL, the smallest amount the pages print);
//   flagAt: ms the pool was spotted, drawn as a dashed tick labelled 'Spotted'; markers: [{ at, label }] drawn in red
//   (pulls, LP changes), each labelled at the top of its line where there is room (placeLabels); from/to: the time range (default the points'); label: the chart's accessible name;
//   restLabel: the words before the last point when nothing is hovered ('Last read').
export function chart(points, opts = {}) {
  const o = {
    height: 220, phoneHeight: 160, value: (v) => sol(v), axis: axisNum, unit: '', zero: true, minTop: 0,
    flagAt: null, markers: [], from: null, to: null, label: 'Chart', restLabel: 'Last read', ...opts,
  };
  const pts = cleanPoints(points);
  const readout = el('p', { class: 'chart-readout', 'aria-live': 'polite' });
  const box = el('div', { class: 'chart-box', tabindex: pts.length ? '0' : null, role: 'group', 'aria-label': `${o.label}. Arrow keys move through the reads.` });
  const wrap = el('div', 'chart', readout, box);
  if (!pts.length) {
    readout.textContent = 'No reads to draw.';
    return wrap;
  }
  const markers = (o.markers || []).filter((m) => finite(m?.at));
  const t0 = o.from ?? Math.min(pts[0][0], ...markers.map((m) => m.at), finite(o.flagAt) ? o.flagAt : Infinity);
  const t1 = o.to ?? Math.max(pts.at(-1)[0], ...markers.map((m) => m.at));
  let cursor = null;
  let g = null; // geometry of the last draw

  const pointText = (i) => {
    const [t, v] = pts[i];
    const near = markers.filter((m) => g && Math.abs(g.X(m.at) - g.X(t)) <= 6).map((m) => m.label).filter(Boolean);
    // In replay the clock is stopped, so 'today' means nothing: always name the day.
    return join([utcTime(t, { seconds: true, day: clock.frozen !== null ? 'always' : 'auto' }), o.value(v), ...near]).join('');
  };
  const rest = () => {
    readout.textContent = `${o.restLabel} ${pointText(pts.length - 1)}`;
  };

  function draw() {
    const W = Math.max(240, Math.round(box.clientWidth || 600));
    const H = window.matchMedia(PHONE).matches ? o.phoneHeight : o.height;
    const vals = pts.map((p) => p[1]);
    const lo = o.zero ? Math.min(0, ...vals) : Math.min(...vals);
    const hi = o.zero ? niceTop(Math.max(o.minTop, ...vals)) : Math.max(...vals);
    const levels = [lo, (lo + hi) / 2, hi].map((v) => [v, String(o.axis(v))]);
    // the left margin fits the longest y label (11 px mono, about 6.7 px a character)
    const m = { l: Math.max(56, 16 + Math.ceil(6.7 * Math.max(...levels.map(([, t]) => t.length)))), r: 12, t: 20, b: 24 };
    const span = t1 - t0 || 1;
    const X = (t) => m.l + ((t - t0) / span) * (W - m.l - m.r);
    const Y = (v) => H - m.b - ((v - lo) / (hi - lo || 1)) * (H - m.t - m.b);
    g = { X, Y, W, H, m };
    const s = svg('svg', { class: 'chart-svg', width: W, height: H, viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true', focusable: 'false' });
    for (const [v, text] of levels) {
      s.append(svg('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: 'chart-grid' }));
      s.append(svg('text', { x: m.l - 8, y: Y(v) + 4, class: 'chart-lab', 'text-anchor': 'end' }, text));
    }
    if (o.unit) s.append(svg('text', { x: m.l - 8, y: m.t - 8, class: 'chart-lab', 'text-anchor': 'end' }, o.unit));
    const { ticks, seconds } = timeTicks(t0, t1, W - m.l - m.r);
    for (const t of ticks) {
      s.append(svg('line', { x1: X(t), x2: X(t), y1: H - m.b, y2: H - m.b + 4, class: 'chart-tick' }));
      s.append(svg('text', { x: X(t), y: H - 6, class: 'chart-lab', 'text-anchor': 'middle' }, utcClock(t, seconds)));
    }
    s.append(svg('text', { x: 4, y: H - 6, class: 'chart-lab', 'text-anchor': 'start' }, 'UTC'));
    s.append(svg('line', { x1: m.l, x2: W - m.r, y1: H - m.b, y2: H - m.b, class: 'chart-axis' }));
    const tops = [];
    if (finite(o.flagAt) && o.flagAt >= t0 && o.flagAt <= t1) {
      s.append(svg('line', { x1: X(o.flagAt), x2: X(o.flagAt), y1: m.t - 6, y2: H - m.b, class: 'chart-flag' }));
      tops.push({ x: X(o.flagAt), text: 'Spotted', cls: 'chart-lab' });
    }
    for (const mk of markers) {
      if (mk.at < t0 || mk.at > t1) continue;
      s.append(svg('line', { x1: X(mk.at), x2: X(mk.at), y1: m.t, y2: H - m.b, class: 'chart-mark' }));
      s.append(svg('path', { d: `M${X(mk.at) - 4} ${m.t - 6}h8l-4 6z`, class: 'chart-mark-head' }));
      if (mk.label) tops.push({ x: X(mk.at), text: String(mk.label), cls: 'chart-lab chart-mark-lab' });
    }
    // 'Spotted' first, then the markers, on the unit's line; one that would cover another is left out.
    const unitSpan = o.unit ? [[m.l - 8 - 6.7 * o.unit.length, m.l - 8]] : [];
    for (const l of placeLabels(tops, { width: W, taken: unitSpan })) {
      s.append(svg('text', { x: l.x, y: m.t - 8, class: l.cls, 'text-anchor': l.anchor }, l.text));
    }
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`).join(' ');
    s.append(svg('path', { d, class: 'chart-line', fill: 'none' }));
    if (pts.length === 1) s.append(svg('circle', { cx: X(pts[0][0]), cy: Y(pts[0][1]), r: 2.5, class: 'chart-dot' }));
    const guide = svg('line', { y1: m.t, y2: H - m.b, class: 'chart-guide', visibility: 'hidden' });
    const dot = svg('circle', { r: 3.5, class: 'chart-dot', visibility: 'hidden' });
    s.append(guide, dot);
    g.guide = guide;
    g.dot = dot;
    box.replaceChildren(s);
    if (cursor !== null) show(cursor);
  }

  function show(i) {
    cursor = Math.max(0, Math.min(pts.length - 1, i));
    const [t, v] = pts[cursor];
    for (const [k, val] of [['x1', g.X(t)], ['x2', g.X(t)]]) g.guide.setAttribute(k, val);
    g.dot.setAttribute('cx', g.X(t));
    g.dot.setAttribute('cy', g.Y(v));
    g.guide.setAttribute('visibility', 'visible');
    g.dot.setAttribute('visibility', 'visible');
    readout.textContent = pointText(cursor);
  }
  function hide() {
    cursor = null;
    g?.guide.setAttribute('visibility', 'hidden');
    g?.dot.setAttribute('visibility', 'hidden');
    rest();
  }
  function nearest(clientX) {
    const r = box.getBoundingClientRect();
    const span = t1 - t0 || 1;
    const t = t0 + ((clientX - r.left - g.m.l) / (g.W - g.m.l - g.m.r)) * span;
    let lo = 0;
    let hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid][0] < t) lo = mid;
      else hi = mid;
    }
    return Math.abs(pts[lo][0] - t) <= Math.abs(pts[hi][0] - t) ? lo : hi;
  }

  box.addEventListener('pointermove', (e) => g && show(nearest(e.clientX)));
  box.addEventListener('pointerdown', (e) => g && show(nearest(e.clientX)));
  box.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse') hide();
  });
  box.addEventListener('blur', hide);
  box.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[e.key];
    if (step === undefined || !g) return;
    e.preventDefault();
    const from = cursor ?? (step < 0 ? pts.length : -1);
    show(finite(step) ? from + step : step < 0 ? 0 : pts.length - 1);
  });

  let lastW = 0;
  const ro = new ResizeObserver(() => {
    const w = Math.round(box.clientWidth);
    if (w && w !== lastW) {
      lastW = w;
      draw();
    }
  });
  ro.observe(box);
  window.matchMedia(PHONE).addEventListener('change', () => draw());
  rest();
  return wrap;
}

// ---------------------------------------------------------------- motion

// Motion is off with the system's reduced-motion setting, and with ?still in the address (for screenshots):
// every section then shows its last frame at once.
export const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
export function still() {
  if (typeof window === 'undefined') return true;
  return window.matchMedia(REDUCED_MOTION).matches || new URLSearchParams(location.search).has('still') || typeof IntersectionObserver === 'undefined';
}

// Adds cls to node once it scrolls into view, then calls onShow once. 'shown' fades a section in as its top
// enters the lower part of the screen (threshold 0, so a section taller than the screen still shows);
// 'in' starts a graphic's motion once enough of the graphic itself is on screen.
export function reveal(node, onShow = null, { threshold = 0, cls = 'shown', margin = '0px 0px -12% 0px' } = {}) {
  if (cls === 'shown') node.classList.add('rv');
  const show = () => {
    node.classList.add(cls);
    onShow?.();
  };
  if (still()) {
    show();
    return node;
  }
  const io = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    io.disconnect();
    show();
  }, { threshold, rootMargin: margin });
  io.observe(node);
  return node;
}

// Counts node's text up to its value over ms, with fmt for each frame; the last frame is fmt(to).
export function countUp(node, to, fmt, ms = 1200) {
  if (!finite(to) || still()) {
    node.textContent = fmt(to);
    return;
  }
  const t0 = performance.now();
  const ease = (x) => 1 - (1 - x) ** 3;
  const frame = (now) => {
    const k = Math.min(1, (now - t0) / ms);
    node.textContent = fmt(k < 1 ? to * ease(k) : to);
    if (k < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- the page shell

const status = { body: null, error: null, okAt: null, timer: null };

// The first /api/board body the status line gets (null if its first read failed), for pages that need a
// setting from it (the watch interval) without asking for the board again.
let firstBoardDone;
export const firstBoard = new Promise((resolve) => {
  firstBoardDone = resolve;
});

// The top bar: the mark and 'Liquidity Pull', the mode pill (replay, live or delayed), 'Record', 'For bots'
// and a Check button that takes the reader to the page's check box (on the board, the one in its last
// section).
export function topBar(path = location.pathname) {
  const nav = (href, text, cls = '') => el('a', { href, class: `nav-link${cls ? ` ${cls}` : ''}`, 'aria-current': path === href ? 'page' : null }, text);
  const go = el('button', { type: 'button', class: 'top-check', 'aria-label': 'Check a token', title: 'Check a token' }, icon('search', { size: 16 }), el('span', 'top-check-t', 'Check'));
  go.addEventListener('click', () => {
    const input = document.getElementById('check-address');
    if (!input) {
      location.assign('/#check');
      return;
    }
    input.scrollIntoView({ behavior: still() ? 'auto' : 'smooth', block: 'center' });
    input.focus({ preventScroll: true });
  });
  return el('div', 'top-in',
    el('a', { href: '/', class: 'brand', 'aria-label': 'Liquidity Pull, home' }, icon('mark', { size: 24 }), el('span', 'brand-t', 'Liquidity Pull')),
    el('p', { class: 'status', id: 'status' }, 'Reading…'),
    el('nav', { class: 'nav', 'aria-label': 'Pages' }, nav('/record', 'Record'), nav('/#bots', 'For bots', 'nav-bots'), go));
}

// The check row: an input and a button; submitting opens /check/<address>. value fills the input.
export function checkRow({ value = '', board = false } = {}) {
  const input = el('input', {
    id: 'check-address', name: 'address', type: 'text', class: 'check-input', placeholder: 'Paste a token, pool or wallet address',
    autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'go', 'aria-describedby': 'check-note',
  });
  input.value = value;
  const err = el('p', { class: 'check-error', id: 'check-error', role: 'alert', hidden: true });
  const form = el('form', { class: 'check', role: 'search', 'aria-label': 'Check an address', novalidate: true },
    el('label', { for: 'check-address', class: 'vh' }, 'Token, pool or wallet address'),
    el('span', 'check-field', icon('search', { size: 18, cls: 'check-ico' }), input),
    el('button', { type: 'submit', class: 'check-btn' }, 'Check'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const found = addressesIn(input.value);
    if (found.length !== 1) {
      err.textContent = !input.value.trim() ? 'Paste an address first.' : found.length > 1 ? 'Paste one address.' : 'Not a Solana address.';
      err.hidden = false;
      input.focus();
      return;
    }
    err.hidden = true;
    location.assign(checkHref(found[0]));
  });
  input.addEventListener('input', () => {
    err.hidden = true;
  });
  const note = el('p', { class: 'check-note', id: 'check-note', data: { board: board ? '1' : null } }, board ? '' : CHECK_NOTE);
  return el('section', { class: `check-row${board ? ' check-board' : ''}`, 'aria-label': 'Check an address' }, form, err, note);
}

// The footer: the mark, the sources, the links (record, CSV, the bot list, method, source) and, once the
// board is read, the replay span or the last scan (setStatus fills #foot-status).
const METHOD_URL = `${SOURCE.url}/blob/main/docs/METHOD.md`;
// board: the board's trade section carries 'Not advice.' itself, so its footer leaves the line out.
export function footer({ board = false } = {}) {
  const item = (name, node) => el('span', 'foot-item', icon(name, { size: 16 }), node);
  return el('div', 'foot-in',
    el('p', 'foot-brand', icon('mark', { size: 22 }), el('span', null, 'Liquidity Pull')),
    el('p', 'foot-row', attribution(), item('solana', 'PumpSwap pools, read on Solana every 10 seconds')),
    el('p', 'foot-row foot-links',
      item('list', link('/record', 'Record')),
      item('download', link('/api/record.csv', 'CSV', { download: 'liquiditypull-record.csv' })),
      item('bot', link('/api/flags.txt', 'Token list')),
      item('braces', link('/api/flags', 'JSON')),
      item('document', outLink(METHOD_URL, 'Method')),
      item('github', outLink(SOURCE.url, 'Source'))),
    el('p', { class: 'foot-row foot-status', id: 'foot-status' }),
    board ? null : el('p', 'foot-row foot-note', 'Not advice.'));
}

// The fixed replay banner, from a body's replay {from, to}; hidden when replay is null.
export function setReplay(replay) {
  const b = document.getElementById('replay');
  if (!b) return;
  const on = !!replay && finite(replay.from) && finite(replay.to);
  b.hidden = !on;
  if (on) b.textContent = `Replay of data recorded ${utcSpan(replay.from, replay.to)}. Not live.`;
}

// The line under the check box: what a check reads live, and what it can answer in replay.
export function setCheckNote(replay) {
  const n = document.getElementById('check-note');
  const text = n?.dataset?.board ? (replay ? BOARD_REPLAY_NOTE : '') : replay ? REPLAY_CHECK_NOTE : CHECK_NOTE;
  if (n && n.textContent !== text) n.textContent = text;
}

// Builds the shell into index.html's #top, #main and #foot, and returns the element a page renders into.
// address prefills the check row (on /check/<address>); check: false leaves the check row out, for a page that places its own (the board, in its top section).
export function shell({ path = location.pathname, address = null, check = true } = {}) {
  document.getElementById('top')?.replaceChildren(topBar(path));
  const page = el('div', { class: 'page', id: 'page' }, stateLine('Loading…'));
  document.getElementById('main')?.replaceChildren(...(check ? [checkRow({ value: address ?? '' })] : []), page);
  document.getElementById('foot')?.replaceChildren(footer({ board: path === '/' }));
  startClock();
  return page;
}

// Feed the status line a body from /api/board: it sets the clock, the replay banner and the line
// 'Solana read 4 s ago · API 2 min ago' (amber, 'Solana reads delayed', after 60 s).
export function setStatus(body) {
  clock.set(body?.now, body?.mode);
  setReplay(body?.mode === 'replay' ? body.replay : null);
  setCheckNote(body?.mode === 'replay');
  status.body = body;
  status.error = null;
  status.okAt = clock.now();
  firstBoardDone?.(body);
  renderStatus();
}

// The board could not be read: keep the last figures and say since when they are not updated.
export function setStatusError(error) {
  status.error = error || new ApiError('Could not reach the server.', { kind: 'network' });
  firstBoardDone?.(null);
  renderStatus();
}

// The mode pill in the top bar: 'Replay of 6–12 Dec' (the span in its title), 'Live', or 'Delayed' when the
// last Solana read is older than a minute; the read times are in its title. Also fills the footer's status.
export function replayLabel(replay) {
  if (!replay || !finite(replay.from) || !finite(replay.to)) return 'Replay';
  const [d1, m1] = utcDay(replay.from).split(' ');
  const [d2, m2] = utcDay(replay.to).split(' ');
  return m1 === m2 ? `Replay of ${d1}–${d2} ${m2}` : `Replay of ${d1} ${m1}–${d2} ${m2}`;
}
function renderStatus() {
  const node = document.getElementById('status');
  const foot = document.getElementById('foot-status');
  if (!node) return;
  const b = status.body;
  let text;
  let title = null;
  let kind = 'wait';
  let footText = '';
  if (!b) {
    const e = status.error;
    text = !e ? 'Reading…' : 'Not reached';
    title = !e ? null : e.kind === 'http' || e.kind === 'parse' ? `Status not read: ${e.message}` : `Server not reached: ${e.message}`;
    kind = e ? 'late' : 'wait';
  } else if (b.mode === 'replay') {
    text = replayLabel(b.replay);
    kind = 'replay';
    title = finite(b.replay?.from) && finite(b.replay?.to) ? `Recorded ${utcSpan(b.replay.from, b.replay.to)}. Not live.` : 'Recorded data. Not live.';
    footText = finite(b.replay?.from) && finite(b.replay?.to) ? `Replay of data recorded ${utcSpan(b.replay.from, b.replay.to)}.` : 'Replay of recorded data.';
  } else {
    const s = b.status || {};
    const now = clock.now();
    const watchAge = finite(s.lastWatchAt) ? now - s.lastWatchAt : null;
    const late = !!s.solanaDelayed || watchAge === null || watchAge > DELAYED_MS;
    text = late ? 'Delayed' : 'Live';
    kind = late ? 'late' : 'live';
    const solana = watchAge === null ? 'Solana not read yet' : late ? `Solana reads delayed: last ${duration(watchAge)} ago` : `Solana read ${duration(watchAge)} ago`;
    const api = finite(s.lastApiOkAt) ? `API ${duration(Math.max(0, now - s.lastApiOkAt))} ago` : 'API not read yet';
    title = `${solana}. ${api}.${status.error ? ` Not updated since ${utcTime(status.okAt, { seconds: true })}.` : ''}`;
    footText = finite(s.lastScanAt) ? `Last scan ${duration(Math.max(0, now - s.lastScanAt))} ago.` : '';
  }
  const key = `${kind}|${text}`;
  if (node.dataset.key !== key) {
    node.dataset.key = key;
    const words = kind === 'replay' && text.startsWith('Replay ') ? ['Replay', el('span', 'pill-more', text.slice('Replay'.length))] : [text];
    node.replaceChildren(kind === 'replay' ? icon('clock', { size: 14 }) : el('span', `pill-dot pill-${kind}`), el('span', 'pill-t', words));
    node.className = `status pill is-${kind}`;
  }
  if (title) node.title = title;
  else node.removeAttribute?.('title');
  node.setAttribute('aria-label', title ? `${text}. ${title}` : text);
  if (foot && foot.textContent !== footText) foot.textContent = footText;
}

function startClock() {
  if (status.timer) return;
  let n = 0;
  const tick = () => {
    if (document.hidden) return;
    renderStatus();
    if (n++ % 5 === 0) tickAgo();
  };
  status.timer = setInterval(tick, SEC);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      renderStatus();
      tickAgo();
    }
  });
}

// ---------------------------------------------------------------- polling

// How long poll() waits after a failed read: its interval, or the server's retry-after when that is longer.
export const retryWait = (e, every) => Math.max(every, (finite(e?.retryAfter) ? e.retryAfter : 0) * SEC);

// Calls fetchJson(url) now and every `every` ms after the last call ended: one request at a time, none
// while the tab is hidden, and a longer wait after a 429 or 503 with retry-after. onData(body) on success,
// onError(ApiError) on failure. until(body): true stops the rounds after that body (a replay's data does
// not change); now() still reads once, and a failed read starts them again. Returns { now() } to poll at
// once (after the running request ends).
export function poll(url, { every = 10_000, onData, onError, until = null } = {}) {
  let timer = null;
  let running = false;
  let again = false;
  let stopped = false;
  let doneAt = 0;
  let wait = every;
  const schedule = (ms) => {
    clearTimeout(timer);
    timer = document.hidden ? null : setTimeout(run, Math.max(0, ms));
  };
  async function run() {
    clearTimeout(timer);
    if (running) {
      again = true;
      return;
    }
    if (document.hidden) return;
    running = true;
    const started = Date.now();
    try {
      const body = await fetchJson(url);
      wait = every;
      stopped = !!until?.(body);
      onData?.(body);
    } catch (e) {
      wait = retryWait(e, every);
      stopped = false;
      onError?.(e);
    } finally {
      running = false;
      doneAt = Date.now();
      if (again) {
        again = false;
        schedule(0);
      } else if (!stopped) schedule(Math.max(wait - (doneAt - started), Math.min(wait, 2 * SEC)));
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(timer);
      timer = null;
    } else if (!running && !stopped) schedule(doneAt + wait - Date.now());
  });
  run();
  return { now: run };
}
