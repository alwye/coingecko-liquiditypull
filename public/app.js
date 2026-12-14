// Routes by location.pathname: the board on '/', and check.js or record.js on /check/<address> and
// /record. Every page gets the shell from ui.js (replay banner, top bar, check row, footer) and a status
// line fed from /api/board every 10 s; in replay, once (the recording does not change). A page module
// exports render(root, ctx), called once per load with
// ctx = { path, address (on /check/, else null), api (ui.fetchJson), ui (the ui.js module) }.
import * as ui from '/ui.js';

const { el, DASH } = ui;
const MIN = 60_000;
const REFRESH_MS = 10_000;
const NEW_ROW_MS = 10_000;
// 'Bots' is inferred from the flag rule's wallet pattern, so the headline says the pattern points to them.
// A replay's data does not change and its clock is stopped: one read of it is enough.
export const isReplay = (body) => body?.mode === 'replay';
// The trading test (README, 'Can you trade them?'): rules fixed first, then run once on pools they had not seen.
// Figures from studies/trading-2026-12-14.json.
export const TRADE_TEST = Object.freeze({
  lead: 'No rule held up. We traded every new pool made by a wallet, seconds after its create. Each rule was fixed first, then run on new pools it had never seen. Two passed a first test, then lost on the next pools. One of them:',
  figs: Object.freeze([
    { fig: '+3.2%', label: 'a trade on 891 new pools', note: '13 Dec 2026, 13:00 to 19:30 UTC. 128 paper trades.', cls: 'fig' },
    { fig: '−9.4%', label: 'a trade on the next 540', note: '19:30 to 23:40 UTC, same rule. 64 paper trades.', cls: 'red' },
    { fig: '−1.0%', label: 'a trade over both', note: '192 paper trades of 1 SOL, after fees, price impact and 1.5 s of latency.', cls: 'red' },
  ]),
});

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function route(path) {
  if (path === '/') return { name: 'board', address: null };
  if (path === '/record') return { name: 'record', address: null };
  if (path === '/check' || path === '/check/') return { name: 'empty', address: null };
  if (path.startsWith('/check/')) return { name: 'check', address: decode(path.slice('/check/'.length)) };
  return { name: 'missing', address: null };
}

async function page(r, root, path) {
  ui.setTitle(r.name === 'record' ? 'Track record' : `Check ${ui.short(r.address)}`);
  try {
    const mod = await import(`/${r.name}.js`);
    await mod.render(root, { path, address: r.address, api: ui.fetchJson, ui });
  } catch (e) {
    if (!(e instanceof ui.ApiError)) console.error(e);
    root.replaceChildren(ui.stateLine(`This page could not be shown. ${e?.message || ''}`.trim(), { error: true }));
  }
}

function main() {
  const path = location.pathname;
  const r = route(path);
  const root = ui.shell({ path, address: r.address, check: r.name !== 'board' });
  if (r.name === 'board') return board(root);
  ui.poll('/api/board', { every: REFRESH_MS, until: isReplay, onData: ui.setStatus, onError: ui.setStatusError });
  if (r.name === 'missing') {
    ui.setTitle('Not found');
    root.replaceChildren(notFoundLine());
    return;
  }
  if (r.name === 'empty') {
    ui.setTitle('Check');
    root.replaceChildren(ui.stateLine('Paste a token, pool or wallet address above to check it.'));
    return;
  }
  page(r, root, path);
}

// The 404 page's line, with the board linked.
export const notFoundLine = () => ui.stateLine(['No page here. Go to ', ui.link('/', 'the board'), '.']);

// ---------------------------------------------------------------- the board

function board(root) {
  ui.setTitle();
  const view = boardView();
  let shown = false;
  ui.poll('/api/board', {
    every: REFRESH_MS,
    until: isReplay,
    onData(body) {
      const keep = scrollAnchors();
      if (!shown) {
        root.replaceChildren(view.el);
        shown = true;
      }
      // After the view is in the page: the status sets the check note under the board's own check row.
      ui.setStatus(body);
      view.update(body);
      keepScroll(keep);
    },
    onError(e) {
      ui.setStatusError(e);
      if (!shown) root.replaceChildren(ui.stateLine(`The board could not be read. ${e.message} Trying again in ${ui.duration(ui.retryWait(e, REFRESH_MS))}.`, { error: true }));
    },
  });
}

// 'live' or 'replay', from the last body. In replay nothing more will be read, so a blank is 'not read'.
let mode = 'live';

// The trading section's words. In replay the clock stopped when the recording ended: the pools were trading
// then, not now, and a flag's age counts to that end.
export const TRADING_WORDS = Object.freeze({
  live: { title: 'Trading now', label: 'Flagged pools trading now', empty: 'No flagged pool is trading now.', tile: 'trading now', ago: ' ago' },
  replay: {
    title: 'Trading when the recording ended', label: 'Flagged pools trading when the recording ended',
    empty: 'No flagged pool was trading when the recording ended.', tile: 'trading when the recording ended', ago: ' before the end',
  },
});
const tradingWords = (m) => TRADING_WORDS[m === 'replay' ? 'replay' : 'live'];
const notRead = (title = null) => el('span', { class: 'muted', title }, mode === 'replay' ? 'not read' : 'not read yet');
const V1_PULL = "Found in the API's liquidity events (before the 10 s watch started). Its transaction was not read on Solana.";

// The board's sections, built once; update(body) rewrites what changed. Open panels, the check row's
// text, focus and the scroll position stay as they are.
function boardView() {
  const headline = el('h1', 'headline');
  const lead = el('p', 'lead');
  const curveBox = el('div', 'curve-slot');
  const curveNote = el('p', 'curve-note');
  const facts = [0, 1, 2].map(() => {
    const fig = el('span', 'fact-fig');
    const label = el('span', 'fact-label');
    const note = el('span', 'fact-note');
    return { el: el('a', { href: '/record', class: 'fact' }, fig, label, note), fig, label, note };
  });
  let curveKey = '';

  const summary = el('section', { class: 'hero', 'aria-label': 'The record so far' },
    el('div', 'hero-text', headline, lead, el('p', 'use', 'Paste a token before you trade it, or give your bot the flagged mints: ', ui.link('/api/flags.txt', '/api/flags.txt'), '.'), ui.checkRow()),
    el('figure', 'hero-curve', el('figcaption', 'curve-title', 'Share of counted pools pulled, by time after the flag'), curveBox, curveNote),
    el('div', 'facts', facts.map((f) => f.el)),
    ui.caption('pools and flags from the API; pulls, signers and liquidity adds read on Solana'));

  const test = el('section', { class: 'sec trade-test', 'aria-labelledby': 'test-h' },
    el('h2', { id: 'test-h' }, 'Can you trade them?'),
    el('p', 'sub', TRADE_TEST.lead),
    el('div', 'test-figs', TRADE_TEST.figs.map((f) => el('div', 'test-fig', el('span', `test-num ${f.cls}`, f.fig), el('span', 'fact-label', f.label), el('span', 'fact-note', f.note)))),
    ui.caption('paper trades on the API\'s new pools and second candles; seeds and pulls read on Solana', ui.outLink(ui.SOURCE.tradeTest, 'How it was tested'), 'Not advice.'));

  const tradingSub = el('p', 'sub');
  const trading = ui.table({
    columns: TRADING_COLUMNS, key: (r) => r.pool, href: (r) => ui.checkHref(r.pool), fold: 'lines',
    label: TRADING_WORDS.live.label, empty: TRADING_WORDS.live.empty, className: 't-trading',
  });
  const tradingTitle = el('h2', { id: 'trading-h' }, TRADING_WORDS.live.title);
  const tradingEmpty = trading.el.querySelector('.tbl-empty');
  const footnote = el('p', 'footnote');
  const tradingSec = el('section', { class: 'sec', 'aria-labelledby': 'trading-h' },
    tradingTitle, tradingSub, trading.el, footnote, ui.caption('SOL and LP read on Solana'));

  const pulledSub = el('p', 'sub');
  const pulls = ui.table({
    columns: PULL_COLUMNS, key: (r) => `${r.pool}:${r.time}`, href: (r) => ui.checkHref(r.pool), fold: 'lines',
    label: 'Pulled in the last 24 hours', empty: 'No pulls in the last 24 hours.', className: 't-pulls',
    rowClass: (r) => (r.kind === 'pull' ? 'is-pull' : null),
  });
  const more = el('p', 'more', 'All pulls: ', ui.link('/record', 'Record'), ' · ', ui.link('/api/record.csv', 'CSV', { download: 'liquiditypull-record.csv' }));
  const pulledSec = el('section', { class: 'sec', 'aria-labelledby': 'pulled-h' },
    el('h2', { id: 'pulled-h' }, 'Pulled in the last 24 hours'), pulledSub, pulls.el, more, ui.caption('pulls and signers read on Solana'));

  const seen = new Map(); // pull row key → when this page first saw it (0: there at the first load)
  let loaded = false;

  function update(b) {
    mode = b.mode === 'replay' ? 'replay' : 'live';
    const rec = b.record || {};
    const h = heroText(b);
    const [pre, fig, post] = h.headline;
    headline.replaceChildren(pre, fig ? el('span', 'fig', fig) : '', post);
    lead.textContent = h.lead;
    factTexts(b).forEach((t, i) => {
      facts[i].fig.textContent = t.fig;
      facts[i].label.textContent = t.label;
      facts[i].note.textContent = t.note;
    });
    const km = rec.km || {};
    const key = JSON.stringify([km.curve?.length, km.curve?.at(-1), km.medianMin]);
    if (key !== curveKey) {
      curveKey = key;
      curveBox.firstChild?.destroy?.();
      curveBox.replaceChildren(ui.pullCurve(km.curve, km.medianMin));
    }
    curveNote.textContent = curveText(rec);

    const every = Number.isFinite(b.settings?.watchSeconds) ? b.settings.watchSeconds : 10;
    const tradingRows = Array.isArray(b.trading) ? b.trading : [];
    const words = tradingWords(mode);
    tradingTitle.textContent = words.title;
    trading.table.setAttribute('aria-label', words.label);
    if (tradingEmpty) tradingEmpty.textContent = words.empty;
    tradingSub.textContent = tradingSubText(mode, tradingRows, every);
    trading.update(tradingRows);
    footnote.textContent = 'Next 30 min: of the pools still trading this long after their flag, the share pulled in the next 30 minutes. Not a forecast. A dash: fewer than 10 to count.';

    const p = b.pulled || {};
    const rows = Array.isArray(p.rows) ? p.rows : [];
    pulledSub.textContent = pulledLine(p, rows.length);
    pulls.update(rows);
    markNew(pulls.table, seen, loaded);
    loaded = true;
  }

  return { el: el('div', 'board', summary, test, tradingSec, pulledSec), update };
}

// A pull row that was not there before is highlighted for 10 s, through redraws.
function markNew(table, seen, loaded) {
  const now = Date.now();
  for (const tr of table.tBodies[0].rows) {
    const k = tr.dataset.key;
    if (!seen.has(k)) seen.set(k, loaded ? now : 0);
    const at = seen.get(k);
    const age = now - at;
    const fresh = at > 0 && age < NEW_ROW_MS;
    tr.classList.toggle('is-new', fresh);
    if (fresh) {
      tr.style.setProperty('--new-delay', `${-age}ms`);
      setTimeout(() => tr.classList.remove('is-new'), NEW_ROW_MS - age);
    }
  }
}

// ---------------------------------------------------------------- board text


// The board's top: the headline ([before, figure, after]) and the lead.
export function heroText(b) {
  const rec = b?.record || {};
  const c = rec.counted || {};
  const s = rec.signers || {};
  const m = rec.km?.medianMin;
  const replay = b?.mode === 'replay';
  // [before, figure, after]: the page shows the figure in red.
  const mins = Number.isFinite(m) ? Math.max(1, Math.round(m)) : null;
  const headline = !(c.n > 0) ? ['No pools flagged yet.', '', '']
    : mins === null ? ['Fewer than half have been pulled so far.', '', '']
      : ['Half were pulled within ', m < 0.5 ? 'a minute' : `${mins} ${ui.plural(mins, 'minute')}`, ' of the flag.'];
  const span = replay && Number.isFinite(rec.from) && Number.isFinite(rec.to) ? `from ${ui.utcDay(rec.from)} to ${ui.utcDay(rec.to, { year: true })}`
    : Number.isFinite(rec.from) ? `since ${ui.utcDay(rec.from, { year: true })}` : 'so far';
  const all = s.read > 0 && s.read === s.pulls && s.byCreator === s.read;
  const pulled = !(c.pulled > 0) ? '' : all ? ` ${ui.int(c.pulled)} were pulled, every one by the wallet that made the pool.` : ` ${ui.int(c.pulled)} ${ui.plural(c.pulled, 'was', 'were')} pulled.`;
  const lead = !(c.n > 0)
    ? 'New PumpSwap pools on Solana with bot-like trading, where the wallet that made the pool holds all the liquidity. None flagged yet.'
    : `New PumpSwap pools on Solana with bot-like trading, where the wallet that made the pool holds all the liquidity. ${ui.int(c.n)} counted pools were flagged ${span} and followed on Solana.${pulled}`;
  return { headline, lead };
}

// The line under the curve: what it counts.
export function curveText(rec) {
  const n = rec?.km?.n;
  return Number.isFinite(n) && n > 0 ? `${ui.int(n)} counted pools, timed from each flag. Pools still trading count as not yet pulled (Kaplan-Meier).` : '';
}

// The three facts under the board's top: pulled, who signed, and liquidity from anyone else.
export function factTexts(b) {
  const rec = b?.record || {};
  const c = rec.counted || {};
  const s = rec.signers || {};
  const adds = rec.outsideAdds || {};
  const rows = Array.isArray(b?.trading) ? b.trading : [];
  return [
    {
      fig: c.n > 0 ? `${ui.int(c.pulled)} of ${ui.int(c.n)}` : DASH,
      label: 'counted pools pulled',
      note: `${ui.int(rows.length)} ${tradingWords(b?.mode).tile}.`,
    },
    {
      fig: s.read > 0 ? `${ui.int(s.byCreator)} of ${ui.int(s.read)}` : DASH,
      label: 'pulls signed by the wallet that made the pool',
      note: s.read > 0 && s.read < s.pulls ? `Read from each pull transaction on Solana; ${ui.int(s.read)} of ${ui.int(s.pulls)} read so far.` : 'Read from each pull transaction on Solana.',
    },
    {
      fig: ui.int(adds.adds),
      label: ui.plural(adds.adds, 'liquidity add by another wallet', 'liquidity adds by other wallets'),
      note: `In the ${ui.int(adds.poolsRead)} ${ui.plural(adds.poolsRead, 'pool')} read on Solana from creation.`,
    },
  ];
}

// The line under the trading section's title. A recording with no Solana reads of these pools (one made
// before v2) does not claim them.
export function tradingSubText(m, rows, every) {
  if (m !== 'replay') return `Flagged pools that still hold their SOL. Read on Solana every ${every} seconds.`;
  if (rows.length && !rows.some((r) => Number.isFinite(r.solNow))) return 'Flagged pools still trading when the recording ended. This recording has no Solana reads of them.';
  return `Flagged pools that still held their SOL when the recording ended. Read on Solana every ${every} seconds.`;
}

function pulledLine(p, shown) {
  const parts = [`${ui.int(p.pulls)} ${ui.plural(p.pulls, 'pull')}`];
  if (p.emptied > 0) parts.push(`${ui.int(p.emptied)} ${ui.plural(p.emptied, 'pool')} emptied by trades`);
  // v1's pulls from the API's liquidity events, never read on Solana (only bodies that count them say so)
  const apiOnly = p.apiOnly > 0 ? ` ${ui.int(p.apiOnly)} of the pulls ${p.apiOnly === 1 ? 'was' : 'were'} found in the API's liquidity events (before the 10 s watch started), not read on Solana.` : '';
  const newest = p.last24h > shown ? ` The ${ui.int(shown)} newest:` : '';
  return `${parts.join(' and ')} in the last 24 hours.${apiOnly}${newest}`;
}

// ---------------------------------------------------------------- cells

const symbolLink = (r) => ui.link(ui.checkHref(r.pool), r.symbol || ui.short(r.mint || r.pool), { class: 'sym', title: [r.name, r.mint && `Mint ${r.mint}`].filter(Boolean).join(' · ') || null });

function tokenCell(r) {
  return el('div', 'tok', symbolLink(r), r.mint ? ui.addr(r.mint, { what: 'mint' }) : null);
}

// In replay the flag's age counts to the end of the recording, '8 min before the end', and the pool's age
// gets its own line (the two do not fit the column on one). m: the page's mode.
export function flaggedCell(r, m = mode) {
  const own = m === 'replay';
  const age = Number.isFinite(r.createdAt) ? ui.agoSpan(r.createdAt, { prefix: 'pool ', suffix: ' old' }) : null;
  return [
    el('span', 'brk mono wide', ui.utcTime(r.flaggedAt)),
    el('span', 'brk muted', ui.agoSpan(r.flaggedAt, { suffix: tradingWords(m).ago }), age ? el('span', own ? 'wide pool-age own-line' : 'wide pool-age', own ? null : ' · ', age) : null, r.status === 'quiet' ? ' · quiet' : null),
  ];
}

const perWallet = (x) => `${ui.int(x)} ${Math.round(x) === 1 ? 'trade' : 'trades'} per wallet`;

function whyCell(r) {
  const a = r.atFlag;
  const reasons = (Array.isArray(r.reasons) ? r.reasons : []).filter((x) => typeof x === 'string');
  const title = reasons.length ? `Flagged: ${reasons.join('; ')}` : null;
  if (!a || !Number.isFinite(a.turnoverDay)) return el('span', { title }, reasons.join(' · ') || DASH);
  const wallets = [];
  if (reasons.some((x) => x.includes('bought')) || !reasons.some((x) => x.includes('per wallet'))) {
    if (Number.isFinite(a.buyers)) wallets.push(`${ui.int(a.buyers)} bought, ${ui.int(a.sellers)} sold`);
  }
  if (reasons.some((x) => x.includes('per wallet')) && Number.isFinite(a.tradesPerWallet)) wallets.push(perWallet(a.tradesPerWallet));
  return el('span', { class: 'why', title },
    el('span', 'brk', `${ui.times(a.turnoverDay)}x liquidity a day`),
    wallets.length ? [el('span', 'brk-sep', ' · '), el('span', 'brk muted-2', ui.join(wallets))] : null);
}

function solCell(r) {
  const pts = Array.isArray(r.spark) ? r.spark : [];
  const label = pts.length >= 2
    ? `SOL in the pool, read on Solana ${ui.utcTime(pts[0][0])} to ${ui.utcTime(pts.at(-1)[0])}: ${ui.sol(pts[0][1])} to ${ui.sol(pts.at(-1)[1])}`
    : 'No SOL read since the flag yet';
  const now = Number.isFinite(r.solNow)
    ? el('span', { class: 'mono fig', title: Number.isFinite(r.solAt) ? `Read on Solana at ${ui.utcTime(r.solAt, { seconds: true })}` : null }, ui.sol(r.solNow))
    : notRead();
  const change = Number.isFinite(r.solChangePct) ? el('span', 'sol-sub muted', `${ui.signedPct(r.solChangePct)} since flag`) : null;
  const lp = Number.isFinite(r.lpDownPct) && r.lpDownPct !== 0
    ? el('span', `sol-lp ${r.lpDownPct > 0 ? 'red' : 'muted'}`, `LP ${r.lpDownPct > 0 ? 'down' : 'up'} ${ui.pctValue(r.lpDownPct)}`)
    : null;
  return el('span', 'solc', ui.sparkline(pts, { label, max: r.solAtFlag }), now, change, lp);
}

const NOT_COUNTED = { lpBurned: 'LP burned', lpUnread: 'LP history not read', coldStart: 'late flag', seenEmpty: 'empty when first seen' };

// On phones the label sits inside the cell, beside the first line only, so the cell stays narrow. Under 10
// pools at risk the rate is blank (a dash, as the footnote says) and the count at risk says why. A pool
// left out of the record has no rate: on phones 'Next 30 min: no rate (LP burned)', so the reason does not
// read as a forecast.
function nextCell(r) {
  const n = r.next30 || {};
  const label = el('span', 'phone muted', 'Next 30 min ');
  if (Number.isFinite(n.rate) || n.why === 'fewAtRisk') {
    const rate = Number.isFinite(n.rate)
      ? el('span', { class: 'mono fig', title: `${ui.percent(n.rate)} of the ${ui.int(n.atRisk)} pools at risk were pulled in the next 30 min` }, ui.inTen(n.rate))
      : el('span', { class: 'mono muted', title: 'No rate: fewer than 10 pools were still trading this long after their flag' }, DASH);
    return [
      el('span', 'brk', label, rate),
      el('span', 'brk-sep', ' · '),
      el('span', 'brk mono muted', Number.isFinite(n.atRisk) ? `${ui.int(n.atRisk)} at risk` : 'too few at risk'),
    ];
  }
  const why = NOT_COUNTED[n.why];
  if (!why) return [label, el('span', 'muted', DASH)];
  return [el('span', 'phone muted', 'Next 30 min: no rate ('), el('span', 'muted', why), el('span', 'phone muted', ')')];
}

function creatorCell(r) {
  const c = r.creator;
  if (!c) return r.walletMade === false ? el('span', 'muted', 'pump.fun pool') : notRead();
  const title = `Wallet ${c.wallet}${Number.isFinite(c.readAt) ? `, read on Solana at ${ui.utcTime(c.readAt)}` : ''}`;
  if (!Number.isFinite(c.made)) return notRead(title);
  const here = (show) => (show ? [el('span', 'brk-sep', ' · '), el('span', 'brk muted', `${ui.int(c.flaggedHere)} flagged here, ${ui.int(c.pulledHere)} pulled`)] : null);
  // A read from before this pool was made, or one that counts fewer pools than this record has from the
  // wallet, is out of date: its counts leave this pool out and would call it the first.
  const stale = (Number.isFinite(c.readAt) && Number.isFinite(r.createdAt) && c.readAt < r.createdAt) || c.flaggedHere > c.made;
  if (stale) return el('span', { class: 'creator', title }, el('span', 'brk muted', 'Wallet read before this pool'), here(c.flaggedHere > 0));
  const first = c.made <= 1 && !(c.withdrawn > 0);
  const made = first
    ? el('span', 'brk muted', 'First pool')
    : el('span', 'brk', el('span', 'nowrap', `${ui.int(c.made)} `, el('span', 'wide', 'PumpSwap '), `${ui.plural(c.made, 'pool')} made,`), ' ',
      el('span', c.withdrawn > 0 ? 'red nowrap' : 'nowrap', `${ui.int(c.withdrawn)} withdrawn`));
  return el('span', { class: 'creator', title }, made, here(c.flaggedHere > 1));
}

function flagToPull(r) {
  const m = r.minutesToPull;
  const main = !Number.isFinite(m) ? el('span', 'muted', DASH) : m < 0 ? el('span', 'words ftp-before', 'before the flag') : el('span', 'mono', ui.duration(m * MIN));
  const why = NOT_COUNTED[r.notCountedReason];
  return [main, why ? el('span', { class: 'muted words', title: `Not counted in the record: ${why}` }, ' · not counted') : null];
}

// Who signed the pull. A pull v1 found in the API's liquidity events was never read on Solana, and the
// tracker does not read it later: 'not read', with the reason in the title.
function signedBy(r) {
  if (r.kind === 'emptied') return null;
  if (r.byCreator === true) return 'creator';
  if (r.byCreator === false) return 'other wallet';
  return r.source === 'v1' ? el('span', { class: 'muted', title: V1_PULL }, 'not read') : notRead();
}

const SHAPES = { withdraw: 'Withdraw', 'withdraw + sell': 'Withdraw + swap', 'in steps': 'In steps', 'sold out': 'Emptied by trades' };

// How long after the block the pull was seen: seconds up to 10 min.
function seenAfter(ms) {
  const s = Math.max(0, ms) / 1000;
  return s < 599.5 ? `${Math.round(s)}${ui.NBSP}s` : ui.duration(ms);
}

// The pull time; phones leave out the seconds. A v1 pull's time comes from the API's liquidity events.
function pulledCell(r) {
  const title = `${ui.utcTime(r.time, { seconds: true, day: 'always' })}${r.source === 'v1' ? `. ${V1_PULL}` : ''}`;
  return [el('span', { class: 'wide', title }, ui.utcTime(r.time, { seconds: true, utc: false })), el('span', { class: 'phone', title }, ui.utcTime(r.time))];
}

const PULL_COLUMNS = [
  { label: 'Token', line: 1, cls: 'c-tok', cell: symbolLink },
  { label: 'Made', line: 0, num: true, cls: 'c-made', cell: (r) => ui.utcTime(r.createdAt) },
  { label: 'Flagged', line: 0, num: true, cls: 'c-flagged', cell: (r) => ui.utcTime(r.flaggedAt) },
  { label: 'Pulled (UTC)', line: 1, num: true, cls: 'c-pulled', cell: pulledCell },
  { label: 'Flag to pull', line: 2, num: true, cls: 'c-ftp', phoneLabel: true, cell: flagToPull },
  {
    label: 'SOL out', line: 1, num: true,
    cell: (r) => (Number.isFinite(r.solOut) ? el('span', 'mono', ui.sol(r.solOut), el('span', 'phone', ' out')) : null),
  },
  { label: 'Signed by', line: 2, phoneLabel: true, cls: 'c-signer', cell: signedBy },
  { label: 'How', line: 2, cell: (r) => (r.shape ? SHAPES[r.shape] ?? r.shape : null) },
  {
    label: 'Seen', line: 0,
    cell: (r) => (Number.isFinite(r.seenAfterMs) ? el('span', 'mono', `${seenAfter(r.seenAfterMs)} after the block`) : null),
  },
  { label: 'Tx', line: 1, end: true, cell: (r) => (r.sig ? ui.solscanLink('tx', r.sig, 'Solscan', { class: 'tx', title: `Transaction ${r.sig} on Solscan` }) : null) },
];

const TRADING_COLUMNS = [
  { label: 'Token', line: 1, cls: 'c-tok', cell: tokenCell },
  { label: 'Flagged', line: 2, cls: 'c-flag', phoneLabel: true, cell: (r) => flaggedCell(r) },
  { label: 'Why flagged', line: 2, cls: 'c-why', cell: whyCell },
  { label: 'SOL in pool', line: 1, end: true, cls: 'c-sol', cell: solCell },
  { label: 'Next 30 min', line: 3, end: true, cls: 'c-next', cell: nextCell },
  { label: 'Creator', line: 3, cls: 'c-creator', cell: creatorCell },
];

// ---------------------------------------------------------------- scroll

// The redraw keeps what the reader looks at in place: the first heading, fact row or table row still
// on screen is measured before and after, and the page scrolls by the difference.
function scrollAnchors() {
  if (window.scrollY <= 0) return null;
  const out = [];
  for (const e of document.querySelectorAll('#page h2, #page .facts, #page tr[data-key]')) {
    const r = e.getBoundingClientRect();
    if (r.bottom > 0 && r.height > 0) out.push({ e, key: e.dataset.key ?? null, body: e.parentElement, top: r.top });
    if (out.length >= 4) break;
  }
  return out;
}

function keepScroll(anchors) {
  for (const a of anchors || []) {
    const e = a.e.isConnected ? a.e : a.key && a.body?.isConnected ? [...a.body.children].find((x) => x.dataset.key === a.key) : null;
    if (!e) continue;
    const d = e.getBoundingClientRect().top - a.top;
    if (Math.abs(d) >= 1) window.scrollBy(0, d);
    return;
  }
}

// In a browser. Loaded in Node (test/public-check.test.js) it only exports its pure functions.
if (typeof document !== 'undefined') main();
