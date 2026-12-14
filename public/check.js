// The check page, /check/<address> (bead toll-8bg.14). One page for a token, pool or wallet: /api/check
// says what the address is, read now on Solana and the Coingecko API, each fact with its source and read
// time. Pools in the record also get their SOL chart, timeline and fee line from /api/pools/<pool>.
// app.js calls render(root, ctx) once per load. The page does not refresh on its own: every check counts
// against the server's per-IP limit, and a reload checks again.
import * as ui from '/ui.js';
import { icon } from '/icons.js';
import { storyCurve } from '/story.js';

const { el, DASH } = ui;
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const CHECK_TIMEOUT_MS = 30_000; // a check reads Solana and the API, a few seconds at most
const BOARD_WAIT_MS = 5_000; // how long the chart caption and the curve wait for the status line's first board read
// The replay's line for an address it does not have, when the server sends none.
const REPLAY_LINE = 'Not in this replay: only addresses in the recording can be checked. A live check of any address needs your own Coingecko API key: see Run it in the README.';
const TRY_ONE = 'Try a pulled one: ';
const RUN_IT = 'Run it in the README';
const BOX_TITLE = 'How pools like this ended';
// How a pull took the SOL out, as the check's sentence says it (src/check.js pullSentence).
const SHAPES = { withdraw: 'in one transaction', 'withdraw + sell': 'in one transaction that also swapped tokens', 'in steps': 'in steps' };
const STATUS_WORD = { trading: 'trading', quiet: 'quiet', emptied: 'emptied', stopped: 'not followed', pulled: 'pulled' };
const FIRST_POOLS = 8; // a wallet's pools shown before 'All N pools'

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const enc = encodeURIComponent;

// 'live' or 'replay', from the check (or the record) once read: in replay nothing more is read on Solana.
let mode = 'live';

// A time on this page: '14:09' today, '7 Dec 02:33' on another day. In replay always with the day: the
// clock stopped at the end of the recording, and its last day is not the reader's today.
export function when(ms, opts = {}, m = mode) {
  return ui.utcTime(ms, { ...opts, day: m === 'replay' ? 'always' : 'auto' });
}

// The line under the check's facts: when it was read live; in replay, that it comes from the recording.
export function checkedText(b, m = b?.mode) {
  return m === 'replay' ? 'Read from the recording' : `Checked ${when(b?.checkedAt, { seconds: true }, m)}`;
}

// One rule for an address, the same as the check row's (ui.js, as the server's src/solana.js isAddress): 32
// to 44 base58 characters that decode to 32 bytes. A string that fails it gets its line here, without a
// request. pickAddress: the path itself, or the one address inside a pasted text or URL.
export const isAddress = ui.isAddress;
export const pickAddress = ui.addressFrom;

export async function render(root, ctx) {
  const address = pickAddress(ctx?.address);
  if (!address) {
    ui.setTitle('Check');
    root.replaceChildren(el('div', 'ck', ui.stateLine('Not a Solana address.', { error: true })));
    return;
  }
  if (address !== ctx.address) {
    // a pasted URL or text in the path: keep the plain address, so a reload checks the same thing
    history.replaceState(null, '', ui.checkHref(address));
    const input = document.getElementById('check-address');
    if (input) input.value = address;
  }
  await run(root, address);
}

// ---------------------------------------------------------------- reading

// The pool's record: { body }, or { error } when the record does not have it (404) or it could not be read.
function record(address) {
  return ui.fetchJson(`/api/pools/${enc(address)}`).then((body) => ({ body }), (error) => ({ error }));
}

// The first /api/board body the status line reads (app.js polls it on every page), so the page does not
// ask for the board again: the watch interval for the chart caption and the record's curve for the box.
// Null if it is not read in time.
function firstBoard() {
  const late = new Promise((resolve) => setTimeout(resolve, BOARD_WAIT_MS, null));
  return Promise.race([ui.firstBoard, late]);
}

async function run(root, address) {
  ui.setTitle(`Check ${ui.short(address)}`);
  root.replaceChildren(el('div', 'ck', ui.stateLine('Reading the address on Solana…')));
  const c = await ui.fetchJson(`/api/check?address=${enc(address)}`, { timeoutMs: CHECK_TIMEOUT_MS })
    .then((body) => ({ body }), (error) => ({ error }));
  const b = c.body ?? null;
  // The record is asked only for a pool it has (the address, or a mint's pool), so no 404 lands in the
  // console. When the check failed, the record may still have the address as a pool.
  const pool = b ? (b.inRecord && typeof b.pool?.address === 'string' ? b.pool.address : null) : c.error?.status === 400 ? null : address;
  const needBoard = !!pool || b?.box?.kind === 'flagged';
  const [rec, board] = await Promise.all([pool ? record(pool) : null, needBoard ? firstBoard() : null]);
  const watch = finite(board?.settings?.watchSeconds) ? board.settings.watchSeconds : null;
  const km = board?.record?.km ?? null;
  // In replay the clock stops at the end of the recording: times and days count from there.
  mode = (b?.mode ?? rec?.body?.mode) === 'replay' ? 'replay' : 'live';
  if (mode === 'replay') ui.clock.set(b?.checkedAt ?? rec?.body?.now, 'replay');
  root.replaceChildren(view({ root, address, pool, c, watch, km }, rec));
}

// ---------------------------------------------------------------- the page

// page: { root, address, pool, c (the check: { body } or { error }), watch }; recState: the record's
// { body } or { error }, or null when it was not asked for.
function view(page, recState) {
  const { c, watch } = page;
  const b = c.body;
  const rec = recState?.body ?? null;
  const recErr = recState?.error ?? null;
  // A record that could not be read (not a plain 'not in the record' for an address the check did not
  // place there) gets a line where the chart and timeline go.
  const recLine = recErr && (b?.inRecord || recErr.status !== 404) ? recordFail(page, recErr) : null;
  const out = el('div', 'ck');
  if (!b) {
    // The check failed: one plain line, and the record's own parts when it has the pool.
    ui.setTitle(rec?.pool?.symbol || `Check ${ui.short(page.address)}`);
    if (c.error?.status === 400) {
      out.append(ui.stateLine(c.error.message || 'Not a Solana address.', { error: true }));
      return out;
    }
    if (rec) out.append(head({ address: page.address, rec }));
    out.append(failLine(page, c.error));
    if (rec) out.append(...recordParts(rec, watch, false));
    else if (recLine) out.append(recLine);
    return out;
  }
  if (b.mode === 'replay' && !b.kind) {
    ui.setTitle(`Check ${ui.short(page.address)}`);
    out.append(el('p', { class: 'state', role: 'status' }, replayLine(b)));
    return out;
  }
  const symbol = b.token?.symbol ?? rec?.pool?.symbol ?? null;
  ui.setTitle(symbol || ui.short(b.address || page.address), b.statusText);
  out.append(result(b, rec, page.address, page.km));
  if (rec) out.append(...recordParts(rec, watch, namesPumpSwap(b)));
  else if (recLine) out.append(recLine);
  if (b.wallet?.pools?.length) out.append(walletPools(b.wallet));
  return out;
}

// Whether the check's own lines already name PumpSwap (src/check.js says 'PumpSwap, the exchange' the first
// time): the fee line under the timeline then says just 'PumpSwap'.
export function namesPumpSwap(b) {
  const texts = [b?.statusText, b?.sentence, b?.flagRule?.text, ...(Array.isArray(b?.facts) ? b.facts.map((f) => f?.text) : []), ...(Array.isArray(b?.notes) ? b.notes : [])];
  return texts.some((t) => typeof t === 'string' && t.includes('PumpSwap'));
}

// Replay, an address it does not have: the server's line as text and links. The pool it offers to try
// (b.example) links to that pool's check, and 'Run it in the README' to that section of the README.
// A link is { text, href, title, out } (out: a link out of the site).
export function replayParts(b) {
  const text = typeof b?.sentence === 'string' && b.sentence ? b.sentence : REPLAY_LINE;
  const found = [];
  const ex = b?.example;
  if (ex && ui.isAddress(ex.address)) {
    const name = typeof ex.symbol === 'string' && ex.symbol ? ex.symbol : ui.short(ex.address);
    const i = text.indexOf(`${TRY_ONE}${name}.`);
    if (i >= 0) found.push({ at: i + TRY_ONE.length, text: name, href: ui.checkHref(ex.address), title: `Check pool ${ex.address}`, out: false });
  }
  // The phrase ends the line: the last one, so a token named like it is not taken for it.
  const r = text.lastIndexOf(RUN_IT);
  if (r >= 0) found.push({ at: r, text: RUN_IT, href: ui.SOURCE.runIt, title: null, out: true });
  found.sort((x, y) => x.at - y.at);
  const out = [];
  let from = 0;
  for (const { at, ...f } of found) {
    if (at < from) continue;
    out.push(text.slice(from, at), f);
    from = at + f.text.length;
  }
  out.push(text.slice(from));
  return out.filter((x) => x !== '');
}

// The same parts for el().
export function replayLine(b) {
  return replayParts(b).map((x) => (typeof x === 'string' ? x : x.out ? ui.outLink(x.href, x.text) : ui.link(x.href, x.text, { title: x.title })));
}

// The pool's record could not be read: say what is missing, and read only the record again (no new check,
// so no per-IP check is spent).
function recordFail(page, e) {
  const btn = el('button', { type: 'button', class: 'ck-again' }, 'Read the record again');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Reading the record…';
    const again = await record(page.pool);
    page.root.replaceChildren(view(page, again));
    // The button is gone: focus moves to what came in its place (the first record section, or the line again).
    const to = page.root.querySelector('.ck-sec h2, #ck-rec-fail');
    if (to) {
      to.tabIndex = -1;
      to.focus();
    }
  });
  return el('div', 'ck-fail',
    el('p', { class: 'state state-error', role: 'alert', id: 'ck-rec-fail', tabindex: '-1' }, `The pool's record could not be read, so its chart and timeline are not shown. ${e?.message || ''}`.trim()),
    btn);
}

// The header, the sentence, whether the pool is busy now (the rule line), notes, facts and the box, with the
// line that closes the result.
function result(b, rec, address, km = null) {
  const facts = Array.isArray(b.facts) ? b.facts.filter((f) => typeof f?.text === 'string') : [];
  // When the sentence is also a fact (a wallet's history, 'No account on Solana.'), it takes that fact's tag.
  const same = facts.findIndex((f) => f.text === b.sentence);
  const refs = linkRefs(b);
  const sentence = b.sentence
    ? el('p', 'ck-sentence', rich(b.sentence, refs), same >= 0 ? [' ', sourceTag(facts[same])] : null)
    : null;
  const notes = (Array.isArray(b.notes) ? b.notes : [])
    .filter((n) => typeof n === 'string' && n && n !== b.sentence)
    .map((n) => el('p', 'ck-note', n));
  const list = facts.filter((_, i) => i !== same).map((f) => el('li', 'ck-fact', el('span', 'ck-fact-t', rich(f.text, refs)), sourceTag(f)));
  const box = boxPart(b.box, km);
  const body = list.length || box
    ? el('div', `ck-body${box && list.length ? '' : ' is-one'}`,
      list.length ? el('ul', { class: 'ck-facts', 'aria-label': 'Facts, each with its source' }, list) : null,
      box)
    : null;
  return el('section', { class: 'ck-result', 'aria-labelledby': 'ck-h' },
    head({ address: b.address || address, b, rec, sentence, rule: ruleLine(b.flagRule), notes }),
    body,
    ui.caption('read on Solana', checkedText(b, mode), 'Not advice.'));
}

// 'How pools like this ended': the check's lines. For a spotted pool, the record's curve (the board's
// 'how fast' curve, from the first /api/board body) under the first line, which says the same in words.
function boxPart(box, km) {
  const lines = (Array.isArray(box?.lines) ? box.lines : []).filter((l) => typeof l === 'string' && l);
  if (!lines.length) return null;
  const curve = box.kind === 'flagged' && Array.isArray(km?.curve) && km.curve.length > 1
    ? ui.reveal(el('div', 'ck-curve', storyCurve(km.curve, km.medianMin, lines[0])), null, { cls: 'in', threshold: 0.3, margin: '0px' })
    : null;
  return el('section', { class: `ck-box${curve ? ' has-curve' : ''}`, 'aria-labelledby': 'ck-box-h' },
    el('h2', { id: 'ck-box-h' }, BOX_TITLE),
    el('p', 'ck-box-lead', lines[0]),
    curve,
    lines.slice(1).map((l) => el('p', null, l)));
}

// Symbol and name with the status chip, the full addresses with Copy, and the links. On phones the
// sentence, the rule and the notes come before the addresses (check.css orders them).
function head({ address, b = null, rec = null, sentence = null, rule = null, notes = [] }) {
  const p = rec?.pool ?? null;
  const kind = b?.kind ?? (p ? 'pool' : null);
  const symbol = b?.token?.symbol ?? p?.symbol ?? null;
  const name = b?.token?.name ?? null;
  const mint = b?.token?.mint ?? p?.mint ?? null;
  const pool = b?.pool?.address ?? p?.pool ?? null;
  const title = el('h1', { class: 'ck-h1', id: 'ck-h' },
    symbol ? el('span', 'ck-sym', symbol) : el('span', { class: 'ck-sym', title: address, translate: 'no' }, ui.short(address)),
    name && name !== symbol ? el('span', 'ck-name', name) : null);
  const chip = b ? el('span', { class: `ck-chip${chipClass(b)}` }, b.statusText || 'Not available') : null;

  const ids = [];
  if (mint) ids.push(idLine('Token', mint, 'token address'));
  if (pool) ids.push(idLine('Pool', pool, 'pool address'));
  if (!ids.length) ids.push(kind === 'wallet' ? idLine('Wallet', address, 'wallet') : idLine('Address', address, 'address'));

  const links = [];
  if (pool) links.push(ui.geckoLink(pool, null, { title: `Pool ${pool} on GeckoTerminal` }));
  else if (mint) links.push(ui.iconLink(`https://www.geckoterminal.com/solana/tokens/${enc(mint)}`, 'geckoterminal', `Token ${mint} on GeckoTerminal`));
  if (pool) links.push(ui.solscanLink('account', pool, null, { title: `Pool ${pool} on Solscan` }));
  else if (mint) links.push(ui.solscanLink('token', mint, null, { title: `Token ${mint} on Solscan` }));
  else links.push(ui.solscanLink('account', address, null, { title: `${kind === 'wallet' ? 'Wallet' : 'Account'} ${address} on Solscan` }));
  links.push(ui.link(`/api/check?address=${enc(address)}`, [icon('document', { size: 16 }), 'JSON'], { class: 'ck-json', title: 'This check as JSON' }));

  return el('header', 'ck-top',
    el('div', 'ck-title', title, chip),
    el('div', 'ck-meta', el('div', 'ck-ids', ids), el('p', 'ck-links', links)),
    sentence, rule, notes);
}

// The chip's colour: ember for a pull; gold for a replay pool still trading when the recording ended (its
// SOL still in, as the board's lit dots); muted when not known.
function chipClass(b) {
  if (b.status === 'pulled') return ' is-pulled';
  if (b.status === null && b.statusText !== 'Not available' && ['trading', 'quiet'].includes(b.inRecord?.status)) return ' is-open';
  return b.status ? '' : ' is-na';
}

// 'Token  5wDw…Fjjc  [copy]': the address short, the full one in the title and in the copy button.
function idLine(label, value, what) {
  return el('p', 'ck-id',
    el('span', 'ck-id-k', label),
    el('span', { class: 'ck-id-v', title: value, translate: 'no' }, ui.short(value)),
    ui.copyButton(value, { what }));
}

// The rule line with its first words set apart: 'Busy now: 25 times the money in the pool traded in 40
// minutes; ...', or for stored record values, when they were read ('Busy by the API's figures at the app's last look (03:05
// UTC): ...'). One read now gets the source tag. 'Spotting rule' and 'Flag rule' are an older server's words.
const RULE_KEY = /^((?:(?:Busy by the API's figures|Not busy by the API's figures|Not known) at the app's last look(?: \([^)]*\))?|Busy now|Not busy now|Not known now):|(?:Spotting|Flag) rule (?:now|at the last API read \([^)]*\)): (?:not available|not known|not met|met))([\s\S]*)$/;
export function ruleParts(text) {
  const m = RULE_KEY.exec(text);
  const stored = /at the app's last look|^(?:Spotting|Flag) rule at the last API read/.test(text) || text.includes('values read');
  return { key: m ? m[1] : null, rest: m ? m[2] : text, stored };
}

function ruleLine(rule) {
  if (!rule || typeof rule.text !== 'string') return null;
  const { key, rest, stored } = ruleParts(rule.text);
  const tag = finite(rule.at) && !stored ? sourceTag({ source: 'Coingecko API', at: rule.at }) : null;
  return el('p', 'ck-rule', key ? [el('span', 'ck-rule-k', key), rest] : rule.text, tag ? [' ', tag] : null);
}

// The grey word after a fact: where it was read ('Solana', 'Coingecko API', 'Record'), with the read time,
// always with its day, in the title.
export function sourceTag(f) {
  const at = finite(f?.at) ? ui.utcTime(f.at, { seconds: true, day: 'always' }) : null;
  return el('span', { class: 'ck-src', title: at ? `Read ${at}` : null }, f?.source || 'Source not given');
}

// Short addresses the API writes into its text ('Made by FxNS…iaQN') become links: wallets to their own
// check, transactions to Solscan. '/api/flags' links to the skip list.
function linkRefs(b) {
  const refs = [];
  const seen = new Set();
  const wallet = (a) => {
    if (!ui.isAddress(a) || seen.has(a)) return;
    seen.add(a);
    refs.push({ find: ui.short(a), punct: true, make: (punct) => walletRef(a, 'wallet', punct) });
  };
  wallet(b.pool?.creator);
  for (const s of Array.isArray(b.pull?.signers) ? b.pull.signers : []) wallet(s);
  const sig = b.pull?.sig;
  if (typeof sig === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) {
    refs.push({ find: ui.short(sig), make: () => ui.solscanLink('tx', sig, ui.short(sig), { class: 'ck-inl', title: `Transaction ${sig} on Solscan` }) });
  }
  refs.push({ find: '/api/flags', make: () => ui.link('/api/flags', '/api/flags', { class: 'ck-inl' }) });
  return refs;
}

// A wallet written short in a line of text: a link to its check, with the full value in the title, and Copy
// after it. punct: the comma or full stop that follows the address in the text, put before Copy, so it does
// not float on its own after the button ('Made by the wallet FRYD…KK36.' then Copy).
function walletRef(a, what = 'wallet', punct = '') {
  const copy = ui.copyButton(a, { what });
  copy.classList.add('copy-inl');
  return [ui.link(ui.checkHref(a), ui.short(a), { class: 'ck-inl', title: `Check wallet ${a}` }), punct, copy].filter((x) => x !== '');
}

// A line of the check's text as page parts: its short addresses linked (for tests too).
export function factParts(text, b) {
  return rich(text, linkRefs(b));
}

// The text with each ref's short form made into its link. A ref whose make() takes the punctuation after it
// (a wallet with Copy) gets it, and the text goes on after that.
function rich(text, refs) {
  let parts = [String(text)];
  for (const r of refs) {
    parts = parts.flatMap((p) => {
      if (typeof p !== 'string' || !p.includes(r.find)) return [p];
      const out = [];
      let i = 0;
      for (let j = p.indexOf(r.find); j >= 0; j = p.indexOf(r.find, i)) {
        if (j > i) out.push(p.slice(i, j));
        i = j + r.find.length;
        const punct = r.punct ? /^[.,;:]/.exec(p.slice(i))?.[0] ?? '' : '';
        out.push(r.make(punct));
        i += punct.length;
      }
      if (i < p.length) out.push(p.slice(i));
      return out;
    });
  }
  return parts;
}

// ---------------------------------------------------------------- when the check fails

// One line for a refused or failed check, and a button that checks again (after the retry-after wait).
function failLine(page, e) {
  const http = e?.status === 429 || e?.status === 503;
  const text = http ? e.message : `The check could not be read. ${e?.message || ''}`.trim();
  const btn = el('button', { type: 'button', class: 'ck-again' }, 'Check again');
  btn.addEventListener('click', () => run(page.root, page.address));
  const wait = finite(e?.retryAfter) && e.retryAfter > 0 ? e.retryAfter : 0;
  if (wait) {
    const until = Date.now() + wait * SEC;
    // The first tick runs before the button is on the page; later ones stop once it has left it.
    const tick = (first) => {
      if (!first && !btn.isConnected) return;
      const left = Math.ceil((until - Date.now()) / SEC);
      btn.disabled = left > 0;
      btn.textContent = left > 0 ? `Check again in ${ui.duration(left * SEC)}` : 'Check again';
      if (left > 0) setTimeout(() => tick(false), Math.min(SEC, until - Date.now()));
    };
    tick(true);
  }
  return el('div', 'ck-fail', el('p', { class: 'state state-error', role: 'alert' }, text), btn);
}

// ---------------------------------------------------------------- pools in the record

// named: the check's lines above already name PumpSwap (namesPumpSwap).
function recordParts(rec, watch, named = true) {
  const out = [];
  const chart = solSection(rec, watch) ?? usdSection(rec);
  if (chart) out.push(chart);
  out.push(timelineSection(rec, named));
  return out;
}

function cleanPoints(points) {
  return (Array.isArray(points) ? points : []).filter((x) => Array.isArray(x) && finite(x[0]) && finite(x[1]));
}

// When a pulled pool was pulled: the block time, else when it was seen (as the record counts it).
function pullTime(p) {
  if (p?.status !== 'pulled' || !p.pull) return null;
  return finite(p.pull.at) ? p.pull.at : finite(p.pull.seenAt) ? p.pull.seenAt : null;
}

// The chart's time range: from the flag when the reads start near it, else from the first read; to the
// last read, or a later liquidity transaction or pull.
function range(rec, first, last) {
  const p = rec.pool;
  const flagAt = finite(p.flaggedAt) ? p.flaggedAt : null;
  const flagIn = flagAt !== null && (flagAt >= first || first - flagAt <= Math.max(2 * MIN, (last - first) / 4));
  const from = flagIn ? Math.min(flagAt, first) : first;
  const later = [...(rec.liq || []).map((e) => e?.at), pullTime(p)].filter((t) => finite(t) && t > last && t - last <= 6 * HOUR);
  return { from, to: Math.max(last, ...later), flagAt, flagIn };
}

// An SPL burn of pool shares, not a PumpSwap withdraw: the burn takes no SOL. Entries stored without
// `withdraw` (read before the withdraw instruction was looked at) are a burn when no SOL left the vault, as
// the server's rule (src/lpstate.js isWithdraw) takes them.
const isBurn = (e) => e?.kind === 'remove' && (typeof e.withdraw === 'boolean' ? !e.withdraw : !(e.solOut > 0));

// Red markers, each with its label on the chart: money put in or taken out, pool shares burned, the pull
// and what was taken out after it, and a pull that has no transaction in the list. The pull comes first: the
// chart labels markers in order where there is room (ui.js placeLabels), and its label matters most.
export function markers(rec, from, to) {
  const p = rec.pool;
  const pull = p.pull || null;
  const follow = new Set((pull?.followUps || []).map((f) => f?.sig).filter(Boolean));
  const out = [];
  let pullDrawn = false;
  for (const e of rec.liq || []) {
    if (!finite(e?.at) || e.at < from || e.at > to || (e.kind !== 'add' && e.kind !== 'remove')) continue;
    const isPull = !!pull?.sig && e.sig === pull.sig;
    pullDrawn ||= isPull;
    out.push({ at: e.at, label: isPull ? 'Pulled' : follow.has(e.sig) ? 'More taken out' : e.kind === 'add' ? 'Money put in' : isBurn(e) ? 'Pool shares burned' : 'Money taken out' });
  }
  const t = pullTime(p);
  if (t !== null && !pullDrawn && !(rec.liq || []).some((e) => pull?.sig && e?.sig === pull.sig) && t >= from && t <= to) {
    out.push({ at: t, label: finite(pull.at) ? 'Pulled' : 'Pulled (seen)' });
  }
  const pulled = (m) => m.label.startsWith('Pulled');
  return [...out.filter(pulled), ...out.filter((m) => !pulled(m))];
}

// 'SOL in the pool': the pool's SOL account read every few seconds, plus that account before and after each
// transaction that put money in or took it out, at the transaction's time, so a pull drops where it happened.
function solSection(rec, watch) {
  const p = rec.pool;
  const reads = cleanPoints(rec.sol).sort((a, b) => a[0] - b[0]);
  // The series keeps a point only after a 0.5% move or 60 s: the record's last vault read ends it, so the
  // readout's 'Last read' is the last read.
  const c = p.chain || {};
  if (reads.length && finite(c.solAt) && finite(c.solNow) && c.solAt > reads.at(-1)[0]) reads.push([c.solAt, c.solNow]);
  if (reads.length < 2) return null;
  const { from, to, flagAt, flagIn } = range(rec, reads[0][0], reads.at(-1)[0]);
  const pts = reads.filter((x) => x[0] >= from && x[0] <= to).map(([t, v]) => [t, v, 1]);
  let inTx = 0;
  for (const e of rec.liq || []) {
    if (!finite(e?.at) || e.at < from || e.at > to || (e.kind !== 'add' && e.kind !== 'remove')) continue;
    if (finite(e.solBefore)) pts.push([e.at, e.solBefore, 0]);
    if (finite(e.solAfter)) pts.push([e.at, e.solAfter, 2]);
    if (finite(e.solBefore) || finite(e.solAfter)) inTx++;
  }
  pts.sort((a, b) => a[0] - b[0] || a[2] - b[2]);
  const chart = ui.chart(pts.map(([t, v]) => [t, v]), {
    label: 'SOL in the pool', unit: 'SOL', minTop: 0.01, flagAt: flagIn ? flagAt : null, markers: markers(rec, from, to), from, to,
  });
  const vault = ui.isAddress(p.chain?.solVault) ? p.chain.solVault : null;
  const vaultCopy = vault ? ui.copyButton(vault, { what: "the pool's SOL account" }) : null;
  vaultCopy?.classList.add('copy-inl');
  // One span: the caption is a flex row, and loose text beside the link would wrap as separate pieces.
  const cap = el('p', 'caption ck-solcap', el('span', null,
    `Read on Solana from the pool's SOL account${vault ? ' ' : ''}`,
    vault ? [ui.solscanLink('account', vault, ui.short(vault), { title: `The pool's SOL account ${vault} on Solscan` }), vaultCopy] : null,
    watch ? ` every ${watch}${ui.NBSP}s` : '',
    inTx ? ', and in each transaction that put money in or took it out.' : '.',
    !flagIn && flagAt !== null ? ` Reads start ${when(reads[0][0])}; the pool was spotted ${when(flagAt)}.` : null));
  return section('ck-sol', 'SOL in the pool', chart, cap);
}

// A USD y label with the digits it needs: '$12.5k', '$1.25k', '$250'.
const usdAxis = (v) => (Math.abs(v) >= 1e6 ? `$${ui.axisNum(v / 1e6)}M` : Math.abs(v) >= 1e3 ? `$${ui.axisNum(v / 1e3)}k` : `$${ui.axisNum(v)}`);

// Pools recorded before v2: the 5-minute USD series of the SOL side.
function usdSection(rec) {
  const pts = cleanPoints((Array.isArray(rec.series) ? rec.series : []).map((x) => (Array.isArray(x) ? [x[0], x[1]] : null))).sort((a, b) => a[0] - b[0]);
  if (pts.length < 2) return null;
  const { from, to, flagAt, flagIn } = range(rec, pts[0][0], pts.at(-1)[0]);
  const chart = ui.chart(pts.filter((x) => x[0] >= from && x[0] <= to), {
    label: 'SOL in the pool, in USD', unit: 'USD', value: (v) => ui.usd(v), axis: usdAxis,
    flagAt: flagIn ? flagAt : null, markers: markers(rec, from, to), from, to,
  });
  return section('ck-usd', 'SOL in the pool, in USD', chart, ui.caption('read every 5 min, before the app read Solana every 10 s'));
}

function section(id, title, ...kids) {
  return el('section', { class: `sec ck-sec ${id}`, 'aria-labelledby': `${id}-h` }, el('h2', { id: `${id}-h` }, title), kids);
}

// ---------------------------------------------------------------- timeline

// Who signed, after the event's first word: ' by its creator', or ' by the wallet X, not its creator' (X
// linked to its check, with Copy). Not read: no 'by', and a sentence after the event: 'Who signed it is not
// read yet.' live; 'was not read' for a v1 pull (nothing will read it) and in replay (nothing more is read).
function signer(e, { v1 = false } = {}) {
  if (e?.byCreator === true) return { by: ' by its creator', unread: '' };
  const s = Array.isArray(e?.signers) ? e.signers.filter(ui.isAddress) : [];
  if (e?.byCreator === false && s.length) {
    const more = s.length > 1 ? ` and ${s.length - 1} more,` : '';
    return { by: [' by the wallet ', walletRef(s[0], 'signer', more ? '' : ','), more, ' not its creator'], unread: '' };
  }
  return { by: '', unread: v1 || mode === 'replay' ? ' Who signed it was not read.' : ' Who signed it is not read yet.' };
}

const solIn = (e) => (finite(e.solBefore) && finite(e.solAfter) ? e.solAfter - e.solBefore : finite(e.solOut) ? -e.solOut : null);

// ' The app saw it 7 s later.': from the transaction's time to when the app saw the pull.
function seenText(at, seenAt) {
  if (!finite(at) || !finite(seenAt)) return '';
  const ms = Math.max(0, seenAt - at);
  return ` The app saw it ${ms < 599_500 ? `${Math.round(ms / SEC)}${ui.NBSP}s` : ui.duration(ms)} later.`;
}

const sharesOf = (x) => (x >= 1 ? 'all its pool shares' : `${ui.percent(x)} of its pool shares`);

// The record's reasons in the check's words (src/check.js plainReason): 'traded 11 times its liquidity in 32
// minutes' is '11 times the money in the pool traded in 32 minutes'.
export function plainReason(s) {
  return String(s).replace(/^traded ([\d.,]+) times its (?:liquidity|size)\b/, '$1 times the money in the pool traded');
}

// An event's text as parts (strings and nodes): 'Pulled by its creator: all its pool shares, 1,278 SOL out, in
// one transaction. The app saw it 7 s later.'
function liqText(e, pull, follow) {
  const { by, unread } = signer(e);
  if (e.kind === 'add') {
    const parts = [finite(e.lpShare) ? `${ui.percent(e.lpShare)} more pool shares` : null, finite(solIn(e)) ? `${ui.sol(solIn(e))} in` : null].filter(Boolean);
    return ['Money put in', by, parts.length ? `: ${parts.join(', ')}` : '', `.${unread}`];
  }
  if (e.kind === 'transfer') return ['Pool shares moved between wallets', by, `.${unread}`];
  const out = finite(e.solOut) ? `${ui.sol(e.solOut)} out` : null;
  const what = [finite(e.lpShare) ? sharesOf(e.lpShare) : null, out].filter(Boolean);
  if (pull && e.sig === pull.sig) {
    if (SHAPES[pull.shape]) what.push(SHAPES[pull.shape]);
    return ['Pulled', by, what.length ? `: ${what.join(', ')}` : '', `.${unread}${seenText(e.at, pull.seenAt ?? e.seenAt)}`];
  }
  // A burn takes no SOL: SOL out of the pool in the same transaction (a swap, say) is told apart from it.
  if (isBurn(e)) {
    const part = finite(e.lpShare) ? `: ${ui.percent(e.lpShare)} of them` : '';
    if (!(e.solOut > 0)) return ['Pool shares burned', by, part, `. No SOL left the pool.${unread}`];
    return ['Pool shares burned', by, part, `. ${ui.sol(e.solOut)} left the pool in the same transaction.${unread}`];
  }
  if (follow.has(e.sig)) return ['More money taken out after the pull', by, out ? `: ${out}` : '', `.${unread}`];
  const more = e.sellInTx === true ? ' More SOL left in the same transaction than those pool shares were worth.' : '';
  return ['Money taken out', by, what.length ? `: ${what.join(', ')}` : '', `.${more}${unread}`];
}

// Rows: made and spotted (Coingecko API), each transaction that put money in or took it out (Solana), the
// pull, emptied, no pool shares left after a pull, and the end of following.
export function timelineRows(rec) {
  const p = rec?.pool || {};
  const rows = [];
  const add = (at, order, key, text, source, sig = null) => {
    if (finite(at)) rows.push({ at, order, key, text, source, sig });
  };
  add(p.createdAt, 0, 'made', 'Pool made.', 'Coingecko API');
  const reasons = (Array.isArray(p.reasons) ? p.reasons : []).filter((x) => typeof x === 'string' && x).map(plainReason);
  add(p.flaggedAt, 3, 'flag', `${p.coldStart ? 'Spotted in a late scan' : 'Spotted'}${reasons.length ? `: ${reasons.join('; ')}` : ''}.`, 'Coingecko API');
  if (p.seenEmpty) {
    const s = p.chain?.solAtFlag;
    add(p.flaggedAt, 4, 'seen-empty', `Already empty on Solana when first seen${finite(s) ? `: ${ui.sol(s)} in the pool` : ''}.`, 'Solana');
  }
  const pull = p.pull || null;
  const follow = new Set((pull?.followUps || []).map((f) => f?.sig).filter(Boolean));
  const liq = Array.isArray(rec?.liq) ? rec.liq.filter((e) => e && finite(e.at)) : [];
  for (const e of liq) add(e.at, 5, `tx:${e.sig ?? e.at}`, liqText(e, pull, follow), 'Solana transaction', e.sig ?? null);
  const pt = pullTime(p);
  if (pt !== null && !liq.some((e) => pull.sig && e.sig === pull.sig)) {
    // A v1 pull found in the API's liquidity events was never read on Solana: no signer or SOL is claimed.
    const v1 = pull.source === 'v1' && typeof pull.byCreator !== 'boolean';
    const { by, unread } = signer(pull, { v1 });
    const what = [!v1 && finite(pull.solOut) ? `${ui.sol(pull.solOut)} out` : null, SHAPES[pull.shape] ?? null].filter(Boolean);
    const text = ['Pulled', by, what.length ? `: ${what.join(', ')}` : '', `.${unread}`,
      finite(pull.at) ? '' : ' The time is when the app saw it.',
      v1 ? " Found in the Coingecko API's list of money put in and taken out, before the app's 10 s watch started. Its transaction was not read on Solana." : ''];
    add(pt, 6, 'pull', text, v1 ? 'Coingecko API' : 'Solana', typeof pull.sig === 'string' ? pull.sig : null);
  }
  if (p.status === 'emptied') add(p.emptiedAt, 7, 'emptied', 'Emptied by trading, with no change in pool shares.', 'Solana');
  // A pulled wallet-made pool whose LP mint supply is 0. Its lp_supply is the 100 units locked at creation,
  // plus any LP burnt before the pull (src/lpstate.js), so the row says only what the LP mint shows.
  if (p.status === 'pulled' && p.walletMade !== false && p.chain?.lpSupplyNow === 0) {
    const removes = liq.filter((e) => e.kind === 'remove');
    const at = removes.length ? removes.at(-1).at : pt;
    add(at, 8, 'locked', 'No pool shares left.', 'Solana');
  }
  add(p.stoppedAt, 9, 'stopped', 'No longer followed.', 'Record');
  return rows.sort((a, b) => a.at - b.at || a.order - b.order);
}

const TIMELINE_COLUMNS = [
  { label: 'UTC', line: 1, cls: 'c-t', cell: (r) => when(r.at, { seconds: true, utc: false }) },
  {
    label: 'Event', line: 2, cls: 'c-ev',
    cell: (r) => [el('span', 'ck-ev', r.text), r.sig ? [' ', ui.solscanLink('tx', r.sig, null, { class: 'tx', title: `Transaction ${r.sig} on Solscan` })] : null],
  },
  { label: 'Source', line: 1, end: true, cls: 'c-src', cell: (r) => el('span', 'muted', r.source) },
];

// 'Trading paid about $4.5k in fees to the pool and $904 to PumpSwap (an estimate).' named: the page has named
// PumpSwap already; else it is 'PumpSwap, the exchange' here. Where the fees to the pool went: to its pool
// shares, which its creator held when its whole history is read and no other wallet put money in or got shares.
export function feeText(rec, named = true) {
  const p = rec?.pool || {};
  const f = p.fees;
  if (!f || !finite(f.lpUsd) || !finite(f.protocolUsd)) return null;
  const liq = Array.isArray(rec.liq) ? rec.liq : [];
  const burned = p.lpBurned || p.walletMade === false;
  const historyRead = p.chain?.historyFrom === 'creation' || liq.some((e) => finite(e?.at) && e.at < p.flaggedAt);
  const others = liq.some((e) => e?.kind === 'transfer' || (e?.kind === 'add' && e.byCreator !== true));
  const whose = burned ? ', whose pool shares are burned'
    : p.walletMade === true && historyRead && !others ? ', whose pool shares its creator held'
      : '';
  const pool = `${ui.usd(f.lpUsd)} in fees to the pool${whose}`;
  const exchange = `${ui.usd(f.protocolUsd)} to ${named ? 'PumpSwap' : 'PumpSwap, the exchange'}`;
  const all = finite(f.creatorUsd) && f.creatorUsd > 0
    ? `${pool}, ${exchange}${named ? '' : ','} and ${ui.usd(f.creatorUsd)} to the token's creator`
    : `${pool}${whose ? ',' : ''} and ${exchange}`;
  return `Trading paid about ${all} (an estimate).`;
}

function feeTitle(p) {
  const r = p.rates;
  const v = p.volume;
  if (!r || !v || !finite(v.lifeUsd)) return null;
  const pct = (bps) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
  const fees = [finite(r.lpBps) ? `${pct(r.lpBps)} to the pool` : null, finite(r.protocolBps) ? `${pct(r.protocolBps)} to PumpSwap` : null, r.creatorBps > 0 ? `${pct(r.creatorBps)} to the token's creator` : null].filter(Boolean);
  return `An estimate from the Coingecko API's volume and the pool's fee rates: ${ui.usd(v.lifeUsd)} traded${v.exact ? '' : ' (estimated after its first day)'}; fees ${fees.join(', ')}`;
}

function timelineSection(rec, named = true) {
  const rows = timelineRows(rec);
  const t = ui.table({ columns: TIMELINE_COLUMNS, rows, key: (r) => r.key, fold: 'lines', label: 'Timeline', empty: 'Nothing recorded.', className: 't-tl' });
  const shown = Array.isArray(rec.liq) ? rec.liq.length : 0;
  const cut = finite(rec.liqTotal) && rec.liqTotal > shown
    ? el('p', 'sub', `Showing the newest ${ui.int(shown)} of ${ui.int(rec.liqTotal)} transactions that put money in or took it out.`)
    : null;
  const fee = feeText(rec, named);
  const pool = rec.pool?.pool;
  // A pull v1 found in the API's liquidity events was not read on Solana; its row says so. No pull: none named.
  const apiPull = rows.some((r) => r.key === 'pull' && r.source === 'Coingecko API');
  const pulled = rec.pool?.status === 'pulled' && !apiPull;
  return section('ck-tl', 'Timeline', cut, t.el,
    fee ? el('p', { class: 'ck-fee', title: feeTitle(rec.pool) }, fee) : null,
    ui.caption(pulled ? 'Money put in and taken out, and the pull, read on Solana' : 'Money put in and taken out, read on Solana',
      typeof pool === 'string' ? ui.link(`/api/pools/${enc(pool)}`, 'Record JSON', { title: "This pool's record as JSON" }) : null));
}

// ---------------------------------------------------------------- wallets

// SOL out with a gold bar, its length against the wallet's largest pull, so the sizes read at a glance.
function solOut(v, max) {
  const bar = el('span', { class: 'ck-bar', 'aria-hidden': 'true' });
  bar.style?.setProperty('--w', `${Math.max(2, Math.min(100, (v / max) * 100)).toFixed(1)}%`);
  return el('span', 'ck-solout', bar, el('span', 'ck-solv', ui.sol(v)));
}

// Phones: the token and its SOL out on the first line, spotted and pulled on the second; made is left out there.
function walletColumns(max) {
  return [
    { label: 'Token', cls: 'c-tok', line: 1, cell: (r) => ui.link(ui.checkHref(r.pool), r.symbol || ui.short(r.pool), { class: 'sym', title: `Pool ${r.pool}` }) },
    { label: 'Made (UTC)', num: true, cls: 'c-made', line: 0, cell: (r) => (finite(r.createdAt) ? when(r.createdAt, { utc: false }) : null) },
    { label: 'Spotted (UTC)', num: true, cls: 'c-spot', line: 2, phoneLabel: 'Spotted', cell: (r) => (finite(r.flaggedAt) ? when(r.flaggedAt, { utc: false }) : null) },
    {
      label: 'Pulled (UTC)', num: true, cls: 'c-pull', line: 2, end: true, phoneLabel: 'Pulled',
      cell: (r) => (finite(r.pulledAt) ? when(r.pulledAt, { utc: false }) : el('span', 'muted words', STATUS_WORD[r.status] ?? DASH)),
    },
    { label: 'SOL out', num: true, cls: 'c-sol', line: 1, end: true, cell: (r) => (finite(r.solOut) ? solOut(r.solOut, max) : null) },
  ];
}

// The first FIRST_POOLS pools, and the rest behind 'All N pools'.
export function walletSplit(pools, first = FIRST_POOLS) {
  const rows = (Array.isArray(pools) ? pools : []).filter((r) => r && typeof r.pool === 'string');
  const more = rows.length > first ? rows.slice(first) : [];
  return { shown: more.length ? rows.slice(0, first) : rows, more, summary: more.length ? `All ${ui.int(rows.length)} pools` : null };
}

function walletPools(w) {
  const { shown, more, summary } = walletSplit(w.pools);
  const max = Math.max(0, ...[...shown, ...more].map((r) => (finite(r.solOut) ? r.solOut : 0)));
  const cols = walletColumns(max || 1);
  const tbl = (rows, label) => ui.table({ columns: cols, rows, key: (r) => r.pool, href: (r) => ui.checkHref(r.pool), fold: 'lines', label, className: 't-wpools' }).el;
  const rest = summary
    ? el('details', 'ck-more', el('summary', null, summary, icon('chevron-down', { size: 16, cls: 'ck-more-ico' })), tbl(more, `Its pools the app spotted, ${shown.length + 1} to ${shown.length + more.length}`))
    : null;
  return section('ck-wp', 'Its pools the app spotted', tbl(shown, 'Its pools the app spotted'), rest, ui.caption('pulls read on Solana'));
}
