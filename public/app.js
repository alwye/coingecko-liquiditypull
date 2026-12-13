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
const VERDICT = 'Busy new PumpSwap pools whose trading pattern points to bots, and whose maker holds all the liquidity. Tollbooth follows each one on Solana until the liquidity leaves.';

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
  const root = ui.shell({ path, address: r.address });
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
      ui.setStatus(body);
      const keep = scrollAnchors();
      if (!shown) {
        root.replaceChildren(view.el);
        shown = true;
      }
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
  const recordLine = el('p', 'record-line');
  const tiles = [0, 1, 2, 3].map(() => {
    const fig = el('span', 'tile-fig');
    const label = el('span', 'tile-label');
    const note = el('span', 'tile-note');
    return { el: el('a', { href: '/record', class: 'tile' }, fig, label, note), fig, label, note };
  });

  let open = false;
  const proofText = el('span');
  const SHOW_WHAT = 'pools already empty on Solana when first seen';
  const showBtn = el('button', { type: 'button', class: 'show-btn', 'aria-expanded': 'false', 'aria-controls': 'already-empty', 'aria-label': `Show ${SHOW_WHAT}` }, 'Show');
  const proof = el('p', 'proof', proofText, ' ', showBtn);
  const emptyTable = ui.table({ columns: EMPTY_COLUMNS, key: (r) => r.pool, href: (r) => ui.checkHref(r.pool), label: 'Pools already empty on Solana when first seen', empty: 'None.', className: 't-empty' });
  const panel = el('div', { class: 'proof-panel', id: 'already-empty', hidden: true }, emptyTable.el);
  let lastEmpty = [];
  showBtn.addEventListener('click', () => {
    open = !open;
    panel.hidden = !open;
    showBtn.textContent = open ? 'Hide' : 'Show';
    showBtn.setAttribute('aria-expanded', String(open));
    showBtn.setAttribute('aria-label', `${open ? 'Hide' : 'Show'} ${SHOW_WHAT}`);
    if (open) emptyTable.update(lastEmpty);
  });

  const summary = el('section', { class: 'summary', 'aria-label': 'The record so far' },
    el('h1', 'verdict', VERDICT),
    recordLine,
    el('div', 'tiles', tiles.map((t) => t.el)),
    proof,
    panel,
    ui.caption('pulls, signers, vaults and liquidity adds read on Solana'));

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
  const more = el('p', 'more', 'All pulls: ', ui.link('/record', 'Record'), ' · ', ui.link('/api/record.csv', 'CSV', { download: 'tollbooth-record.csv' }));
  const pulledSec = el('section', { class: 'sec', 'aria-labelledby': 'pulled-h' },
    el('h2', { id: 'pulled-h' }, 'Pulled in the last 24 hours'), pulledSub, pulls.el, more, ui.caption('pulls and signers read on Solana'));

  const seen = new Map(); // pull row key → when this page first saw it (0: there at the first load)
  let loaded = false;

  function update(b) {
    mode = b.mode === 'replay' ? 'replay' : 'live';
    const rec = b.record || {};
    recordLine.textContent = recordText(rec);
    tileTexts(b).forEach((t, i) => {
      tiles[i].fig.textContent = t.fig;
      tiles[i].label.textContent = t.label;
      tiles[i].note.textContent = t.note;
    });

    const se = rec.notCounted?.seenEmpty;
    lastEmpty = Array.isArray(b.alreadyEmpty) ? b.alreadyEmpty : [];
    proof.hidden = !(se?.n > 0);
    if (se?.n > 0) proofText.textContent = proofLine(se);
    if (open) emptyTable.update(lastEmpty);

    const every = Number.isFinite(b.settings?.watchSeconds) ? b.settings.watchSeconds : 10;
    const tradingRows = Array.isArray(b.trading) ? b.trading : [];
    const words = tradingWords(mode);
    tradingTitle.textContent = words.title;
    trading.table.setAttribute('aria-label', words.label);
    if (tradingEmpty) tradingEmpty.textContent = words.empty;
    tradingSub.textContent = tradingSubText(mode, tradingRows, every);
    trading.update(tradingRows);
    footnote.textContent = `Next 30 min: of flagged pools still trading this long after their flag, how many were pulled in the next 30 minutes. Record since ${since(rec.from)}. An average, not a forecast for this pool. A dash: fewer than 10 were at risk, so there is no rate.`;

    const p = b.pulled || {};
    const rows = Array.isArray(p.rows) ? p.rows : [];
    pulledSub.textContent = pulledLine(p, rows.length);
    pulls.update(rows);
    markNew(pulls.table, seen, loaded);
    loaded = true;
  }

  return { el: el('div', 'board', summary, tradingSec, pulledSec), update };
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

const since = (from) => (Number.isFinite(from) ? `${ui.utcDay(from)} ${ui.utcClock(from)} UTC` : 'its start');

export function recordText(rec) {
  const c = rec.counted || {};
  const km = rec.km || {};
  const start = Number.isFinite(rec.from) ? `Since ${ui.utcDay(rec.from, { year: true })} ${ui.utcClock(rec.from)} UTC` : 'So far';
  if (!(c.n > 0)) return `${start}: no pools flagged while trading yet.`;
  const m = km.medianMin;
  const mins = Number.isFinite(m) ? Math.round(m) : null;
  const half = mins === null ? 'Fewer than half were pulled so far' : m < 0.5 ? 'Half were pulled within a minute of the flag' : `Half were pulled within ${mins} ${ui.plural(mins, 'minute')} of the flag`;
  return `${start}: ${ui.int(c.n)} counted ${ui.plural(c.n, 'pool')} flagged while trading, ${ui.int(c.pulled)} pulled. ${half} (Kaplan-Meier, n=${ui.int(km.n)}).`;
}

export function tileTexts(b) {
  const rec = b.record || {};
  const s = rec.signers || {};
  const km = rec.km || {};
  const row = (t) => (km.table || []).find((x) => x.t === t);
  const share = (t, words) => {
    const x = row(t)?.pulled;
    return Number.isFinite(x) ? `${ui.percent(x)} within ${words}` : `none followed ${words} yet`;
  };
  const m = km.medianMin;
  const rows = Array.isArray(b.trading) ? b.trading : [];
  const trading = rows.length;
  // From the rows the figure counts, quiet pools included (the record's lpBurned.trading leaves them out).
  const burned = rows.filter((r) => r.lpBurned || r.walletMade === false).length;
  // No LP tokens in supply at the flag and some burned, LP history not read yet: not "none burned".
  const unread = rows.filter((r) => r.notCountedReason === 'lpUnread').length;
  const lpNote = [
    burned > 0 ? `${ui.int(burned)} ${ui.plural(burned, 'has', 'have')} burned LP.` : null,
    unread > 0 ? `${ui.int(unread)} ${ui.plural(unread, 'has its', 'have their')} LP history not read yet.` : null,
  ].filter(Boolean).join(' ') || 'None have burned LP.';
  const adds = rec.outsideAdds || {};
  // What the signer figure rules out: counted pools are not picked by who holds their LP tokens, so a pull by
  // a wallet they were moved to counts as another wallet; and signers come from the transaction, not from the
  // API's tx_from_address, which can be a separate fee payer.
  const signerNote = 'Signers read from each pull transaction on Solana. LP tokens moved to another wallet would show as another signer.';
  return [
    {
      fig: s.read > 0 ? `${ui.int(s.byCreator)} of ${ui.int(s.read)}` : DASH,
      label: 'pulls signed by the wallet that made the pool',
      note: s.read > 0 && s.read < s.pulls ? `${signerNote} ${ui.int(s.read)} of ${ui.int(s.pulls)} read so far.` : s.read > 0 ? signerNote : 'No pull transaction read on Solana yet.',
    },
    {
      fig: !Number.isFinite(m) ? DASH : m < 0.5 ? '<1 min' : `${Math.round(m)} min`,
      label: Number.isFinite(m) ? 'half of flagged pools pulled by then' : 'fewer than half of flagged pools pulled so far',
      note: `${share(30, '30 min')}, ${share(120, '2 h')}. Pools still trading count as not yet pulled.`,
    },
    {
      fig: ui.int(trading),
      label: `flagged ${ui.plural(trading, 'pool')} ${tradingWords(b.mode).tile}`,
      note: lpNote,
    },
    {
      fig: ui.int(adds.adds),
      label: ui.plural(adds.adds, 'liquidity add by another wallet', 'liquidity adds by other wallets'),
      note: `in ${ui.int(adds.poolsRead)} ${ui.plural(adds.poolsRead, 'pool')} whose liquidity history was read on Solana from creation, as for pools flagged before the 10 s watch started. The watch reads the others from their flag on.`,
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

function proofLine(se) {
  return `${ui.int(se.n)} more ${ui.plural(se.n, 'pool was', 'pools were')} already empty on Solana when first seen, while the API still showed ${ui.usd(se.apiReserveUsd)} of reserve (${ui.int(se.vaultsRead)} of ${ui.int(se.n)} vaults read). Not counted.`;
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

const EMPTY_COLUMNS = [
  { label: 'Token', cls: 'c-tok', cell: tokenCell },
  { label: 'API reserve at first sight', num: true, cell: (r) => ui.usd(r.apiReserveUsd) },
  { label: 'SOL in vault', num: true, cell: (r) => (Number.isFinite(r.solInVault) ? ui.sol(r.solInVault) : el('span', 'muted', 'not read')) },
  { label: 'First seen (UTC)', num: true, cell: (r) => ui.utcTime(r.firstSeenAt, { utc: false }) },
];

// ---------------------------------------------------------------- scroll

// The redraw keeps what the reader looks at in place: the first heading, tile row or table row still
// on screen is measured before and after, and the page scrolls by the difference.
function scrollAnchors() {
  if (window.scrollY <= 0) return null;
  const out = [];
  for (const e of document.querySelectorAll('#page h2, #page .tiles, #page .proof, #page tr[data-key]')) {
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
