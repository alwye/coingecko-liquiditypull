// The record page, /record (bead toll-8bg.15): how every spotted pool ended. Everything comes from
// /api/record (the record summary, one page of 50 pulls, the pools left out, the watch gaps and the
// recorded 6 Dec study); the spotting rule in the method comes from /api/flags, and the names of every
// spotted pool from /api/record.csv, to tell apart pools that share a symbol. app.js calls render(root,
// ctx) once; the page then reads /api/record again every 30 s (in replay only when the reader asks for
// another page) and patches what changed, keeping the scroll position, the open panels and the focus.
//
// The first screen is one sentence, four figures and the board's curve; every other part sits in a closed
// <details> with a plain summary, one click away. The words at the top (summaryLine, leftOutLine,
// kmSubLine, curveAria) are exported for the tests.
//
// Every figure sits in an element tagged data-f="<where it is in the JSON>" and data-fmt="<how it is
// written>". A path starts at the /api/record body ('record.km.medianMin'), at a table row ('row.solOut':
// the row whose key is the tr's data-key, in the list named by the table's data-rows), at /api/flags
// ('flags.rule') or at a counting constant in src/ ('const:EMPTY'). The page test reads these and
// compares each figure with the JSON. A token's name is 'row.symbol' ('text'); the tag after a name that
// several pools share is 'row.pool' ('start4': its first 4 characters).
import * as ui from '/ui.js';
import { icon } from '/icons.js';
import { storyCurve } from '/story.js';

const { el, DASH } = ui;
const MIN = 60_000;
const REFRESH_MS = 30_000;
// The names of every spotted pool (/api/record.csv) are read again at most this often, in live.
const NAMES_MS = 10 * 60_000;
// All pulls shows this many rows of its page until the reader asks for the rest.
const SHORT_ROWS = 10;

// Counting constants the API does not send, as in src/ (the page test checks them there).
const CONST = {
  EMPTY: 0.05, // src/chain.js: a pull leaves the SOL vault under 5% of its peak since the flag
  LATE_SCAN_MIN: 15, // src/tracker.js LATE_SCAN_MS: a scan this long after the previous one flags late
  MIN_AT_RISK: 10, // src/record.js: no next-30 rate below this many pools at risk
  WINDOW_MIN: 30, // src/record.js: the next-30 window
  GAP_S: 60, // src/tracker.js GAP_MS: the watch not completing a read this long is a gap
  MAX_GAPS: 500, // src/tracker.js: the server keeps the latest 500 gaps
};

// ---------------------------------------------------------------- small pieces

// A figure from the JSON (see the top of the file).
const fig = (text, f, fmt, cls = '') => el('span', { class: cls || null, data: { f, fmt } }, text);
const int = (n, f, cls) => fig(ui.int(n), f, 'int', cls);
const pct = (x, f, cls) => fig(Number.isFinite(x) ? ui.percent(x) : DASH, f, 'pct', cls);
// A time with its day and 'UTC': '6 Dec 04:52 UTC', or '6 Dec 2026 04:52 UTC' with year.
const dayTime = (ms, f, { year = false, seconds = false } = {}) => fig(Number.isFinite(ms) ? `${ui.utcDay(ms, { year })} ${ui.utcClock(ms, seconds)} UTC` : DASH, f, 'time');
// A time in a table column headed '(UTC)': '23:28' today, '6 Dec 23:28' on another day.
const cellTime = (ms, f, seconds = false) => (Number.isFinite(ms) ? fig(ui.utcTime(ms, { seconds, utc: false }), f, 'time') : null);
// Minutes as the board writes durations: '42 s', '4 min', '1.6 h'.
const minutes = (m, f, cls) => fig(ui.duration(m * MIN), f, 'min', cls);
// API text with its first letter in lower case, to follow a colon.
const lower = (s) => (typeof s === 'string' && s ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const text = (s, f, cls = '') => fig(s, f, 'text', cls);
// Parts with sep between them, each part kept whole (ui.join flattens array parts one level).
const joinAll = (parts, sep) => parts.filter((p) => p !== null && p !== undefined && p !== false && p !== '').flatMap((p, i) => (i ? [sep, p] : [p]));

// Dollars as the study gives them (to the cent), signed: -1232.97 → '−$1,232.97', -904.3 → '−$904.30',
// 817.56 → '+$817.56'. Every study dollar has at most 2 decimals, so cents show each one exactly and the
// totals line up. signed: false and cents: false for a plain amount ('$89,394').
function usdExact(x, { signed = true, cents = true } = {}) {
  if (!Number.isFinite(x)) return DASH;
  const a = Math.abs(x);
  const [i, f] = (cents ? a.toFixed(2) : String(a)).split('.');
  return `${x < 0 ? '−' : signed && x > 0 ? '+' : ''}$${Number(i).toLocaleString('en')}${f ? `.${f}` : ''}`;
}

// 'live' or 'replay', from the last body. In replay nothing more will be read, so a blank is 'not read'.
let mode = 'live';
const V1_PULL = "Found in the API's list of adds and removes (before the 10 s watch started). Its transaction was not read on Solana.";

// A value in percent exactly as the study gives it, signed: -9.6 → '−9.6%', 0.9 → '+0.9%'.
function pctExact(p) {
  if (!Number.isFinite(p)) return DASH;
  return `${p < 0 ? '−' : p > 0 ? '+' : ''}${String(Math.abs(p))}%`;
}

// Half pulled by: whole minutes, one decimal under a minute.
// The half-pulled time rounds up: it is read as 'by N min', a bound.
const medianText = (m) => (m < 1 ? (Math.ceil(m * 10) / 10).toFixed(1) : String(Math.ceil(m)));

// A node's children from nested arrays of strings and nodes; empty parts are skipped.
const fill = (node, ...kids) => node.replaceChildren(...kids.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false && x !== ''));

// Rebuilds a node's children only when sig changes, so links and buttons inside keep their focus.
function patch(node, sig, build) {
  if (node._sig === sig) return;
  node._sig = sig;
  fill(node, build());
}

const section = (id, title, ...kids) => el('section', { class: 'sec', 'aria-labelledby': id }, el('h2', { id }, title), ...kids);

// A closed panel: a plain summary with a chevron, the rest one click away. Its parts are patched inside
// it, so it stays open or closed through refreshes. title is a string, nodes, or a node to fill later.
function fold(title, ...kids) {
  const t = title instanceof Node && title.className === 'rec-more-t' ? title : el('span', 'rec-more-t', title);
  return el('details', 'rec-more', el('summary', null, t, icon('chevron-down', { size: 18 })), el('div', 'rec-more-in', kids));
}

// 'a', 'a or b', 'a, b or c'.
const orList = (parts) => parts.flatMap((p, i) => (i === 0 ? [p] : [i === parts.length - 1 ? ' or ' : ', ', p]));

// The UTC range of some rows' times: '6 Dec 04:52 to 6 Dec 22:50 UTC', or one time when both ends
// fall in the same minute.
function rangeOf(rows, field, list) {
  const ts = rows.map((r) => r[field]).filter(Number.isFinite);
  if (!ts.length) return null;
  const at = (ms) => `${ui.utcDay(ms)} ${ui.utcClock(ms)}`;
  const lo = at(Math.min(...ts));
  const hi = at(Math.max(...ts));
  if (lo === hi) return [fig(lo, `${list}*${field}`, 'onetime'), ' UTC'];
  return [fig(lo, `${list}*${field}`, 'mintime'), ' to ', fig(hi, `${list}*${field}`, 'maxtime'), ' UTC'];
}

// ---------------------------------------------------------------- tables: columns

// The token's name, a link to its check. A symbol that more than one spotted pool carries gets the first 4
// characters of its pool address after it, muted, as the board names pools (story.js symOf): 'BEAT CrkN'.
// The name and the tag are figures of their own, so the name's text stays row.symbol.
export function symbolLink(r) {
  const name = fig(r.symbol || ui.short(r.mint || r.pool), r.symbol ? 'row.symbol' : r.mint ? 'row.mint' : 'row.pool', r.symbol ? 'text' : 'addr', 'sym-name');
  const tag = r.symbol && r.symTag ? fig(r.symTag, 'row.pool', 'start4', 'sym-tag') : null;
  if (tag) tag.title = `Pool ${r.pool}. More than one spotted pool is named ${r.symbol}.`;
  return ui.link(ui.checkHref(r.pool), tag ? [name, ' ', tag] : name, { class: tag ? 'sym has-tag' : 'sym', title: r.mint ? `Mint ${r.mint}` : `Pool ${r.pool}` });
}

// ---------------------------------------------------------------- names that repeat

// Every cell of a CSV text (RFC 4180: quoted cells, "" for a quote, CRLF or LF line ends).
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = typeof text === 'string' ? text : '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (s[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (c !== '\r') cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

// The pool and symbol of each row of /api/record.csv, one row per spotted pool. The CSV puts a ' before a
// symbol that starts with = + - @ or a tab, so a spreadsheet does not run it as a formula: it comes off here.
export function csvNames(text) {
  const [head = [], ...rows] = parseCsv(text);
  const p = head.indexOf('pool');
  const s = head.indexOf('symbol');
  if (p < 0 || s < 0) return [];
  const plain = (x) => (x.startsWith("'") && /^[=+\-@\t\r]/.test(x.slice(1)) ? x.slice(1) : x);
  return rows.filter((r) => r[p]).map((r) => ({ pool: r[p], symbol: r[s] ? plain(r[s]) : null }));
}

// The symbols more than one pool carries, across lists of { pool, symbol } rows.
export function repeatedNames(...lists) {
  const pools = new Map();
  for (const list of lists) {
    for (const r of Array.isArray(list) ? list : []) {
      if (!r?.pool || typeof r.symbol !== 'string' || !r.symbol) continue;
      if (!pools.has(r.symbol)) pools.set(r.symbol, new Set());
      pools.get(r.symbol).add(r.pool);
    }
  }
  return new Set([...pools].filter(([, set]) => set.size > 1).map(([sym]) => sym));
}

// The rows with symTag, the start of the pool address, where the symbol repeats. A row's table signature
// is its JSON, so a row is drawn again when its tag comes or goes.
export const tagNames = (rows, dups) => (Array.isArray(rows) ? rows : []).map((r) => (r?.symbol && r.pool && dups.has(r.symbol) ? { ...r, symTag: String(r.pool).slice(0, 4) } : r));

function tokenCell(r) {
  if (!r.mint) return el('div', 'tok', symbolLink(r));
  const a = ui.addr(r.mint, { what: 'mint' });
  const short = a.querySelector('.addr');
  if (short) Object.assign(short.dataset, { f: 'row.mint', fmt: 'addr' });
  return el('div', 'tok', symbolLink(r), a);
}

const KM_COLUMNS = [
  { label: 'Time since spotted', cls: 'c-t', cell: (r) => [int(r.t, 'row.t'), ' min'] },
  {
    label: 'Pulled by then', num: true,
    cell: (r) => (Number.isFinite(r.pulled) ? pct(r.pulled, 'row.pulled') : el('span', { class: 'muted', title: 'No pool was followed this long yet.', data: { f: 'row.pulled', fmt: 'pct' } }, DASH)),
  },
  { label: 'Pools still followed then', num: true, cell: (r) => int(r.atRisk, 'row.atRisk') },
];

const NOT_COUNTED = { lpBurned: 'pool shares burned', lpUnread: 'pool share history not read', coldStart: 'spotted late', seenEmpty: 'empty when first seen' };
const SHAPES = { withdraw: 'Withdraw', 'withdraw + sell': 'Withdraw + swap', 'in steps': 'In steps', 'sold out': 'Emptied by trades' };

function flagToPull(r) {
  const m = r.minutesToPull;
  const main = !Number.isFinite(m) ? null : m < 0 ? fig('before it was spotted', 'row.minutesToPull', 'neg', 'words') : minutes(m, 'row.minutesToPull');
  const why = NOT_COUNTED[r.notCountedReason];
  if (!main && !why) return null;
  return [main ?? el('span', 'muted', DASH), why ? [' ', el('span', { class: 'left-tag', title: `Left out of the figures: ${why}` }, 'left out')] : null];
}

// How long after the block the pull was seen: seconds up to 10 min.
function seenAfter(ms) {
  const s = Math.max(0, ms) / 1000;
  return s < 599.5 ? `${Math.round(s)} s` : ui.duration(ms);
}

// A pull v1 found in the API's liquidity events was never read on Solana, and the tracker does not read it
// later: 'not read', with the reason in the title. In replay nothing more is read either.
function signedBy(r) {
  if (r.kind === 'emptied') return null;
  if (r.byCreator === true) return fig('creator', 'row.byCreator', 'signer', '');
  if (r.byCreator === false) return fig('other wallet', 'row.byCreator', 'signer', '');
  const s = fig(r.source === 'v1' || mode === 'replay' ? 'not read' : 'not read yet', 'row.byCreator', 'signer', 'muted');
  if (r.source === 'v1') s.title = V1_PULL;
  return s;
}

// The pull time; a v1 pull's time comes from the API's liquidity events, and its title says so.
function pulledTime(r) {
  const t = cellTime(r.time, 'row.time', true);
  if (t && r.source === 'v1') t.title = V1_PULL;
  return t;
}

// The board's pulls table, with every part shown: on phones each row is a block of label-value pairs.
const PULL_COLUMNS = [
  { label: 'Token', cls: 'c-tok', cell: symbolLink },
  { label: 'Made (UTC)', num: true, cls: 'c-made', cell: (r) => cellTime(r.createdAt, 'row.createdAt') },
  { label: 'Spotted (UTC)', num: true, cls: 'c-flagged', cell: (r) => cellTime(r.flaggedAt, 'row.flaggedAt') },
  { label: 'Pulled (UTC)', num: true, cls: 'c-pulled', cell: pulledTime },
  { label: 'Spotted to pull', num: true, cls: 'c-ftp', cell: flagToPull },
  { label: 'SOL out', num: true, cls: 'c-solout', cell: (r) => (Number.isFinite(r.solOut) ? fig(ui.sol(r.solOut), 'row.solOut', 'sol') : null) },
  { label: 'Signed by', cls: 'c-signer', cell: signedBy },
  { label: 'How', cls: 'c-how', cell: (r) => (r.shape ? fig(SHAPES[r.shape] ?? r.shape, 'row.shape', 'shape', '') : null) },
  // Folded, the label says 'after the block' and the value is only the time.
  { label: 'Seen', phoneLabel: 'Seen after the block', cls: 'c-seen', cell: (r) => (Number.isFinite(r.seenAfterMs) ? el('span', null, fig(seenAfter(r.seenAfterMs), 'row.seenAfterMs', 'ms'), el('span', 'wide', ' after the block')) : null) },
  { label: 'Tx', cls: 'c-tx', cell: (r) => (r.sig ? ui.solscanLink('tx', r.sig, null, { class: 'tx', title: `Transaction ${r.sig} on Solscan`, data: { f: 'row.sig', fmt: 'sig' } }) : null) },
];

const EMPTY_COLUMNS = [
  { label: 'Token', cls: 'c-tok', cell: tokenCell },
  { label: 'The API showed', num: true, cell: (r) => (Number.isFinite(r.apiReserveUsd) ? fig(ui.usd(r.apiReserveUsd), 'row.apiReserveUsd', 'usd') : null) },
  { label: 'SOL in the pool', num: true, cell: (r) => (Number.isFinite(r.solInVault) ? fig(ui.sol(r.solInVault), 'row.solInVault', 'sol') : el('span', 'muted', 'not read')) },
  { label: 'First seen (UTC)', num: true, cell: (r) => cellTime(r.firstSeenAt, 'row.firstSeenAt') },
];

const STATUS = { trading: 'trading', quiet: 'quiet', pulled: 'pulled', emptied: 'emptied by trades', stopped: 'no longer followed' };

const LEFT_COLUMNS = [
  { label: 'Token', cls: 'c-tok', cell: tokenCell },
  { label: 'Spotted (UTC)', num: true, cell: (r) => cellTime(r.flaggedAt, 'row.flaggedAt') },
  { label: 'Status', cell: (r) => fig(STATUS[r.status] ?? r.status, 'row.status', 'status', '') },
  { label: 'Pulled or emptied (UTC)', num: true, cell: (r) => (Number.isFinite(r.pulledAt) ? cellTime(r.pulledAt, 'row.pulledAt') : cellTime(r.emptiedAt, 'row.emptiedAt')) },
];

const GAP_WHY = { restart: 'server restart', slow: 'reads slow', 'reads failed': 'reads failed' };

const GAP_COLUMNS = [
  { label: 'From (UTC)', num: true, cell: (r) => cellTime(r.from, 'row.from', true) },
  { label: 'To (UTC)', num: true, cell: (r) => cellTime(r.to, 'row.to', true) },
  { label: 'Length', num: true, cell: (r) => fig(ui.duration(r.to - r.from), 'row', 'span') },
  { label: 'Why', cell: (r) => fig(GAP_WHY[r.why] ?? r.why ?? DASH, 'row.why', 'gapwhy', '') },
];

// ---------------------------------------------------------------- the recorded toll study

// A study row's path: exitRules by id, or the foresight row.
const rulePath = (r) => (r.id === 'foresight' ? 'study.foresight' : `study.exitRules[id=${r.id}]`);

function tollColumns(later) {
  return [
    {
      label: 'Rule', cls: 'c-rule',
      cell: (r) => [text(r.rule, `${rulePath(r)}.rule`), r.id === 'foresight' && r.note ? el('span', 'toll-sub', text(r.note, 'study.foresight.note')) : null],
    },
    { label: 'Positions', num: true, cell: (r) => int(r.positions, `${rulePath(r)}.positions`) },
    { label: 'Pulled before exit', num: true, cell: (r) => int(r.pulledBeforeExit, `${rulePath(r)}.pulledBeforeExit`) },
    {
      // Totals in ink: red is kept for pull markers, 'LP down' and withdrawn counts; the minus sign carries the sign.
      label: 'Total', num: true, cls: 'c-total',
      cell: (r) => {
        const p = rulePath(r);
        const tone = r.id === 'foresight' ? 'muted' : '';
        const out = [fig(usdExact(r.totalUsd), `${p}.totalUsd`, 'usdx', tone)];
        if (r.lostToLaterPulls > 0 && Number.isFinite(r.totalUsdLaterPulls)) {
          out.push(el('span', 'toll-sub', '(', fig(usdExact(r.totalUsdLaterPulls), `${p}.totalUsdLaterPulls`, 'usdx'),
            Number.isFinite(later) ? [' counting the ', int(later, 'study.sample.laterPulls.pools'), ' later pulls'] : ' counting the later pulls', ')'));
        } else if (r.openInLaterPulls > 0) {
          out.push(el('span', 'toll-sub', '(not counting the later pulls of ', int(r.openInLaterPulls, `${p}.openInLaterPulls`), ' open positions)'));
        }
        return out;
      },
    },
  ];
}

// 'Out after 5 min: average −9.6%, middle value +0.9%, 7 of 57 wiped out.'
function tokenPart(x) {
  const p = `study.tokenFromFlag[exitMin=${x.exitMin}]`;
  return ['Out after ', int(x.exitMin, `${p}.exitMin`), ' min: average ', fig(pctExact(x.meanPct), `${p}.meanPct`, 'pctx'), ', middle value ', fig(pctExact(x.medianPct), `${p}.medianPct`, 'pctx'),
    ', ', int(x.wipedOut, `${p}.wipedOut`), ' of ', int(x.n, `${p}.n`), ' wiped out.'];
}

// 'the report said −$1,338', from a corrected figure's reportSaid.
function reportSaid(rs, p) {
  if (!rs || typeof rs !== 'object') return null;
  const said = [];
  if (Number.isFinite(rs.totalUsdLaterPulls)) said.push(fig(usdExact(rs.totalUsdLaterPulls), `${p}.reportSaid.totalUsdLaterPulls`, 'usdx'), ' counting the later pulls');
  else if (Number.isFinite(rs.medianUsd)) said.push('a middle value of ', fig(usdExact(rs.medianUsd, { signed: false, cents: false }), `${p}.reportSaid.medianUsd`, 'usdx'));
  else if (Number.isFinite(rs.pools)) said.push(int(rs.pools, `${p}.reportSaid.pools`), ' pools');
  else if (typeof rs.text === 'string') said.push(text(rs.text, `${p}.reportSaid.text`));
  if (!said.length) return null;
  return ['Corrected by the second run: the report said ', said, rs.note ? ['. ', text(rs.note, `${p}.reportSaid.note`)] : null, '.'];
}

// One note on a figure: what it is for, the study's note, and what the second run corrected. The pointers
// into the research files (source, secondRun, reportSaid.source) stay in /api/record and the study file:
// those files are not in this repo, so the page does not list them.
function noteItem(what, obj, p) {
  if (!obj || typeof obj !== 'object') return null;
  const note = obj.note && p !== 'study.foresight' ? text(obj.note, `${p}.note`) : null;
  const fix = obj.corrected ? reportSaid(obj.reportSaid, p) : null;
  if (!note && !fix) return null;
  return el('li', null, el('span', 'src-what', what), ': ', note, note && fix ? ' ' : null, fix);
}

// The study's notes panel: where its sources are, then a note for each figure that has one.
export function studyNotes(s, shownRules, tokenRows, whyRows) {
  const items = [
    noteItem('Sample', s.sample, 'study.sample'),
    noteItem('Later pulls', s.sample?.laterPulls, 'study.sample.laterPulls'),
    ...shownRules.map((r) => noteItem(text(r.rule, `${rulePath(r)}.rule`), r, rulePath(r))),
    ...tokenRows.map((x) => noteItem(['Holding the token, after ', int(x.exitMin, `study.tokenFromFlag[exitMin=${x.exitMin}].exitMin`), ' min'], x, `study.tokenFromFlag[exitMin=${x.exitMin}]`)),
    ...whyRows.map((x) => noteItem(text(x.text, `study.why[id=${x.id}].text`), { ...x, note: null }, `study.why[id=${x.id}]`)),
  ].filter(Boolean);
  const src = s.sources || {};
  return [
    el('p', null, src.root ? ['Sources: ', text(src.root, 'study.sources.root'), '. '] : null,
      'The source of each figure in that run is in /api/record. A second run with its own code checked each report on the same data; where it corrected a figure, the note says what the report said.'),
    items.length ? el('ul', 'src-list', items) : null,
  ];
}

function tollBox(s) {
  const rules = (Array.isArray(s.exitRules) ? s.exitRules : []).filter((r) => r && r.onRecord);
  const shown = s.foresight ? [...rules, { ...s.foresight, id: 'foresight' }] : rules;
  const later = s.sample?.laterPulls?.pools;
  const t = ui.table({ columns: tollColumns(later), rows: shown, key: (r) => r.id, fold: 'labels', label: 'Exit rules of the recorded paper test', className: 'r-toll r-keep', rowClass: (r) => (r.id === 'foresight' ? 'is-foresight' : null) });
  t.table.dataset.rows = 'toll';
  const tokenRows = (Array.isArray(s.tokenFromFlag) ? s.tokenFromFlag : []).filter((x) => x && x.onRecord);
  const whyRows = (Array.isArray(s.why) ? s.why : []).filter((x) => x && x.onRecord);
  const lp = s.sample?.laterPulls;
  const day = Date.parse(s.date);
  const sourcesPanel = el('details', 'sources', el('summary', null, 'Sources and notes'), studyNotes(s, shown, tokenRows, whyRows));
  // 'The 6 Dec study: could another wallet earn the pool's fees?'
  const title = [Number.isFinite(day) ? ['The ', fig(ui.utcDay(day), 'study.date', 'date', ''), ' study: '] : 'The recorded study: ',
    text(lower(s.title || 'Could another wallet earn the pool\'s fees?'), 'study.title', '')];
  return fold(title,
    el('div', 'toll',
      el('p', 'toll-label', text(s.label || 'Recorded study', 'study.label', '')),
      el('p', 'toll-paper', text(s.paperLine, 'study.paperLine')),
      s.answer ? el('p', 'toll-answer', text(s.answer, 'study.answer')) : null,
      t.el,
      lp && Number.isFinite(lp.pools) ? el('p', 'footnote', 'The ', int(lp.pools, 'study.sample.laterPulls.pools'), ' later pulls: ', lp.note ? text(lower(lp.note), 'study.sample.laterPulls.note') : 'pools pulled after the data ended.') : null,
      tokenRows.length ? [el('p', 'toll-line', s.tokenFromFlagLead ? text(s.tokenFromFlagLead, 'study.tokenFromFlagLead') : 'Holding the token from when it was spotted instead', ':'),
        el('ul', 'toll-list', tokenRows.map((x) => el('li', null, tokenPart(x))))] : null,
      whyRows.length ? [el('p', 'toll-line', s.whyLead ? text(s.whyLead, 'study.whyLead') : 'Why:'),
        el('ul', 'toll-list', whyRows.map((x) => el('li', null, text(x.text, `study.why[id=${x.id}].text`))))] : null,
      sourcesPanel,
      // The Method and data section's own caption carries the attribution, once for the section.
      ui.sourceCaption('Recorded study: every figure in this box comes from the study in /api/record.')));
}

// ---------------------------------------------------------------- the words of the sections

// The reasons a spotted pool is left out of the figures, in the order the page names them. The first one
// that names pool shares says what they are: '(LP tokens)'.
const LEFT_OUT = [
  { key: 'seenEmpty', short: 'already empty when first seen' },
  { key: 'lpBurned', short: 'with burned pool shares', glossed: 'with burned pool shares (LP tokens)' },
  { key: 'coldStart', short: 'spotted late' },
  { key: 'lpUnread', short: 'whose pool share history is not read yet', glossed: 'whose pool share (LP token) history is not read yet' },
];
const leftOf = (r) => LEFT_OUT.filter((x) => r?.notCounted?.[x.key]?.n > 0);
const leftTotal = (r) => leftOf(r).reduce((s, x) => s + r.notCounted[x.key].n, 0);
const glossAt = (r) => leftOf(r).find((x) => x.glossed)?.key ?? null;

// The days of the record: ' from 6 to 12 Dec', ' from 30 Nov to 2 Dec', ' on 12 Dec'.
function daySpan(from, to) {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  if (ui.sameUtcDay(from, to)) return [' on ', fig(ui.utcDay(to), 'record.to', 'day')];
  const a = new Date(from);
  const b = new Date(to);
  const month = a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth();
  return [' from ', month ? fig(String(a.getUTCDate()), 'record.from', 'mday') : fig(ui.utcDay(from), 'record.from', 'day'), ' to ', fig(ui.utcDay(to), 'record.to', 'day')];
}

// Under the title: the span replayed, or when the page last read the record.
function headLine(b) {
  const r = b.record || {};
  const from = Number.isFinite(r.from) ? dayTime(r.from, 'record.from', { year: true }) : null;
  if (b.mode === 'replay') return from ? ['Replay of recorded data: ', from, ' to ', dayTime(b.now, 'now'), '.'] : 'Replay of recorded data.';
  return [from ? ['Since ', from, '. '] : null, 'Updated live, last at ', fig(ui.utcTime(b.now), 'now', 'time'), ' (', el('span', { data: { f: 'now', fmt: 'ago' } }, ui.agoSpan(b.now)), ').'];
}

// '1,905 pools spotted from 6 to 12 Dec are in the figures: 1,897 pulled, 8 still trading when the
// recording ended.' Live: '1,905 pools spotted since 6 Dec are in the figures: 1,897 pulled, 8 still trading.'
export function summaryLine(r, mode) {
  const c = r?.counted || {};
  if (!(c.n > 0)) return 'No spotted pools are in the figures yet.';
  const replay = mode === 'replay';
  const when = replay ? daySpan(r.from, r.to) : Number.isFinite(r.from) ? [' since ', fig(ui.utcDay(r.from), 'record.from', 'day')] : null;
  const parts = [[int(c.pulled, 'record.counted.pulled'), ' pulled']];
  if (c.emptied > 0) parts.push([int(c.emptied, 'record.counted.emptied'), ' emptied by trades']);
  if (c.stopped > 0) parts.push([int(c.stopped, 'record.counted.stopped'), ' no longer followed']);
  if (c.quiet > 0) parts.push([int(c.quiet, 'record.counted.quiet'), ' quiet (no trade for an hour)']);
  parts.push([int(c.trading, 'record.counted.trading'), replay ? ' still trading when the recording ended' : ' still trading']);
  return [int(c.n, 'record.counted.n'), ` ${ui.plural(c.n, 'pool')} spotted`, when, ` ${c.n === 1 ? 'is' : 'are'} in the figures: `, joinAll(parts, ', '), '.',
    c.chainUnknown > 0 ? [' ', int(c.chainUnknown, 'record.counted.chainUnknown'), ' not read on Solana yet.'] : null];
}

// 'The figures leave out 129 other spotted pools: already empty when first seen, with burned pool shares
// (LP tokens) or spotted late.' The sum is of record.notCounted.*.n.
export function leftOutLine(r) {
  const n = leftTotal(r);
  if (!n) return 'No spotted pool is left out of the figures.';
  const g = glossAt(r);
  return ['The figures leave out ', fig(ui.int(n), 'record.notCounted*n', 'sum'), ` other spotted ${ui.plural(n, 'pool')}: `,
    orList(leftOf(r).map((x) => (x.key === g ? x.glossed : x.short))), '.'];
}

// One line per reason, for the panel under that line.
function leftOutItems(r) {
  const nc = r.notCounted || {};
  const was = (n) => ui.plural(n, 'was', 'were');
  const words = {
    seenEmpty: (n) => ` ${was(n)} already empty on Solana when first seen.`,
    lpBurned: (n) => ` had ${n === 1 ? 'its' : 'their'} pool shares burned by the time ${n === 1 ? 'it was' : 'they were'} spotted: pump.fun pools, or a wallet burned them.`,
    coldStart: (n) => [` ${was(n)} spotted late, in a scan more than `, int(CONST.LATE_SCAN_MIN, 'const:LATE_SCAN_MIN'), ' min after the one before.'],
    lpUnread: (n) => ` had no pool shares in supply when spotted, and some burned; ${n === 1 ? 'its' : 'their'} history is not read yet.`,
  };
  return leftOf(r).map((x) => el('li', null, int(nc[x.key].n, `record.notCounted.${x.key}.n`), words[x.key](nc[x.key].n)));
}

// Over the curve: 'Share of the 1,905 pools pulled, by time since spotted.'
export function kmSubLine(r) {
  const n = r?.km?.n;
  if (!(n > 0)) return 'No pools in the figures yet.';
  return ['Share of the ', int(n, 'record.km.n'), ` ${ui.plural(n, 'pool')} pulled, by time since spotted.`];
}

// The curve in words, for screen readers: 'Share of the 1,905 pools pulled, by time since spotted: half
// by 40 min, 71% by 1 h, 90% by 2 h, 94% by 3 h.'
export function curveAria(r) {
  const km = r?.km || {};
  const at = (t) => (Array.isArray(km.curve) ? km.curve.find((p) => p?.t === t)?.pulled : undefined);
  const said = [
    Number.isFinite(km.medianMin) ? `half by ${medianText(km.medianMin)} min` : null,
    ...[[60, '1 h'], [120, '2 h'], [180, '3 h']].filter(([t]) => Number.isFinite(at(t))).map(([t, w]) => `${ui.percent(at(t))} by ${w}`),
  ].filter(Boolean);
  return `Share of the ${ui.int(km.n ?? 0)} pools pulled, by time since spotted${said.length ? `: ${said.join(', ')}` : ''}.`;
}

// The four figures beside the curve: pulled, still trading, half pulled by, signed by the creator.
function bigFigs(b) {
  const r = b.record || {};
  const c = r.counted || {};
  const s = r.signers || {};
  const m = r.km?.medianMin;
  const one = (glyph, value, label, tone = '') => el('p', 'rf', el('span', 'rf-top', glyph, el('span', `rf-fig${tone ? ` ${tone}` : ''}`, value)), el('span', 'rf-label', label));
  return [
    one(el('span', 'glyph ring-g', ''), int(c.pulled, 'record.counted.pulled'), 'pulled', 'rf-ember'),
    one(el('span', 'glyph disc-g', ''), int(c.trading, 'record.counted.trading'), b.mode === 'replay' ? 'still trading when the recording ended' : 'still trading', 'rf-gold'),
    Number.isFinite(m)
      ? one(icon('clock', { size: 18 }), [fig(medianText(m), 'record.km.medianMin', 'minr'), el('span', 'rf-unit', ' min')], 'until half were pulled')
      : one(icon('clock', { size: 18 }), el('span', { data: { f: 'record.km.medianMin', fmt: 'minr' } }, DASH), 'fewer than half pulled so far'),
    s.read > 0
      ? one(icon('wallet', { size: 18 }), int(s.byCreator, 'record.signers.byCreator'),
        s.read >= s.pulls ? ['of ', int(s.read, 'record.signers.read'), ' pulls signed by the creator'] : ['of the ', int(s.read, 'record.signers.read'), ' pulls read so far, signed by the creator'], 'rf-ember')
      : null,
  ];
}

const NEXT_COLUMNS = [
  { label: 'Time since spotted', cls: 'c-t', cell: (r) => [int(r.t, 'row.t'), ' min'] },
  {
    label: 'Pulled in the next 30 min', num: true,
    cell: (r) => (Number.isFinite(r.rate) ? pct(r.rate, 'row.rate') : el('span', { class: 'muted', title: 'Too few pools were still followed then.', data: { f: 'row.rate', fmt: 'pct' } }, DASH)),
  },
  { label: 'Pools still followed then', num: true, cell: (r) => int(r.atRisk, 'row.atRisk') },
];

function nextLead(km) {
  const rows = Array.isArray(km.next30) ? km.next30 : [];
  const blank = rows.some((x) => x && !Number.isFinite(x.rate));
  return ['Of the pools still followed at each time, the share pulled in the next ', int(CONST.WINDOW_MIN, 'const:WINDOW_MIN'), ' minutes.',
    blank ? [' A dash: fewer than ', int(CONST.MIN_AT_RISK, 'const:MIN_AT_RISK'), ' pools were still followed then.'] : null];
}

function kmNote(kmRows) {
  const unknown = kmRows.some((x) => !Number.isFinite(x.pulled)) ? ' A dash: no pool was followed that long yet.' : '';
  return `Pools still trading count as not yet pulled, and pools no longer followed count up to their last read.${unknown}`;
}

// '130 wallets made more than one of the 1,905 pools: 793 pools between them.'
function creatorsLine(r) {
  const cl = r.clusters || {};
  const n = r.counted?.n;
  if (!(n > 0)) return 'No pools in the figures yet.';
  if (!(cl.wallets > 0)) return ['No wallet made more than one of the ', int(n, 'record.counted.n'), ' pools.'];
  return [int(cl.wallets, 'record.clusters.wallets'), ` ${ui.plural(cl.wallets, 'wallet')} made more than one of the `, int(n, 'record.counted.n'), ' pools: ',
    int(cl.pools, 'record.clusters.pools'), ' pools between them.'];
}

// The wallets that made the most pools in the figures, each a link to its check: 'DxxV…L5qS  19 pools'.
function walletList(r) {
  const top = Array.isArray(r.clusters?.topWallets) ? r.clusters.topWallets : [];
  return top.map((w, i) => el('li', 'wl',
    icon('wallet', { size: 16 }),
    ui.link(ui.checkHref(w.wallet), ui.short(w.wallet), { class: 'wl-a', title: `Check wallet ${w.wallet}`, data: { f: `record.clusters.topWallets.${i}.wallet`, fmt: 'addr' } }),
    ui.copyButton(w.wallet, { what: 'wallet' }),
    el('span', 'wl-n', int(w.pools, `record.clusters.topWallets.${i}.pools`), ` ${ui.plural(w.pools, 'pool')}`)));
}

// With the pools spotted late: 'With them added, half of the 1,925 pools were pulled by 40 min.'
function lateLine(r) {
  const w = r.withLate || {};
  if (!(r.notCounted?.coldStart?.n > 0) || !(w.n > 0)) return null;
  return ['With them added, ', Number.isFinite(w.medianMin)
    ? ['half of the ', int(w.n, 'record.withLate.n'), ' pools were pulled by ', fig(medianText(w.medianMin), 'record.withLate.medianMin', 'minr'), ' min.']
    : ['fewer than half of the ', int(w.n, 'record.withLate.n'), ' pools were pulled so far.']];
}

function signersLine(r) {
  const s = r.signers || {};
  if (!(s.pulls > 0)) return 'No pulls in the figures yet.';
  if (!(s.read > 0)) return ['None of the ', int(s.pulls, 'record.signers.pulls'), ' pulls in the figures has been read on Solana yet.'];
  const all = s.read >= s.pulls;
  return [int(s.byCreator, 'record.signers.byCreator'), ' of ', all ? null : 'the ', int(s.read, 'record.signers.read'),
    all ? ' pulls in the figures were' : ' pulls read so far were', ' signed by the wallet that made the pool, read from each pull transaction on Solana.',
    all ? null : [' ', int(s.read, 'record.signers.read'), ' of ', int(s.pulls, 'record.signers.pulls'), ' are read.'],
    s.otherWallet > 0 ? [' ', int(s.otherWallet, 'record.signers.otherWallet'), ` ${ui.plural(s.otherWallet, 'was', 'were')} signed by another wallet.`] : null];
}

const FEE_PAYER = 'The API names one wallet per transaction, and it can be a wallet that only paid the fee, so the signers are read on Solana instead.';
// gloss: no line above has said what pool shares are.
const heldLine = (gloss) => `Pools are not picked by who holds their pool shares${gloss ? ' (LP tokens)' : ''}, so a pull by a wallet the shares were moved to would count as another wallet.`;

function addsLine(r) {
  const a = r.outsideAdds || {};
  if (!(r.counted?.n > 0)) return null;
  return ['In the ', int(a.poolsRead, 'record.outsideAdds.poolsRead'), ' of the ', int(r.counted.n, 'record.counted.n'), ' pools whose history was read on Solana from their creation, other wallets added SOL and tokens to the pool ',
    int(a.adds, 'record.outsideAdds.adds'), ` ${ui.plural(a.adds, 'time')}. The watch reads the others from when they were spotted, so adds before then are not seen.`];
}

// '2,026 of the 2,034 spotted pools lost their SOL: 2,002 pulled, 24 emptied by trades. 129 of them are
// left out of the figures above, and marked so.' The spotted total is record.counted.n plus the pools left
// out; the left-out pulls are pulls.total less the pulled and emptied pools in the figures.
function pullsSub(b) {
  const p = b.pulls || {};
  const r = b.record || {};
  const c = r.counted || {};
  if (!(p.total > 0)) return 'No spotted pool has been pulled or emptied yet.';
  const spotted = Number.isFinite(c.n) ? c.n + leftTotal(r) : null;
  const left = Number.isFinite(c.pulled) ? p.total - c.pulled - (c.emptied || 0) : null;
  return [int(p.total, 'pulls.total'), spotted > 0 ? [' of the ', fig(ui.int(spotted), 'record.counted.n+record.notCounted*n', 'sum'), ' spotted pools'] : ` spotted ${ui.plural(p.total, 'pool')}`,
    ' lost their SOL: ', int(p.pulls, 'pulls.pulls'), ' pulled, ', int(p.emptied, 'pulls.emptied'), ' emptied by trades.',
    left > 0 ? [' ', fig(ui.int(left), 'pulls.total-record.counted.pulled-record.counted.emptied', 'diff'), ` of them ${left === 1 ? 'is' : 'are'} left out of the figures above, and marked so.`] : null];
}

// Under the table: v1's pulls from the API's liquidity events, never read on Solana (only bodies that
// count them say so).
function apiOnlyLine(p) {
  if (!(p.apiOnly > 0)) return null;
  return [int(p.apiOnly, 'pulls.apiOnly'), ` of the pulls ${p.apiOnly === 1 ? 'was' : 'were'} found in the API's list of adds and removes (before the 10 s watch started), not read on Solana.`];
}

// How the record is counted, in plain words. 'Kaplan-Meier' is named here once, and said what it is.
function methodKids(rule) {
  const lead = typeof rule === 'string' && rule ? ['The spotting rule: ', text(rule, 'flags.rule')]
    : rule === null ? 'The spotting rule is in /api/flags.' : 'The spotting rule: reading it from /api/flags.';
  return [
    el('p', 'rec-p', lead),
    el('p', 'rec-p', 'Only pools made by a wallet are in the figures, each timed from when it was spotted. A pool is pulled at the block of the withdraw that leaves its SOL under ',
      pct(CONST.EMPTY, 'const:EMPTY'), ' of its highest since it was spotted. Signed by the creator: the wallet that made the pool is among the signers of that transaction.'),
    el('p', 'rec-p', 'The share pulled by each time is a Kaplan-Meier estimate, the usual way to measure how long things last when some have not ended yet: pools still trading count as not yet pulled, and pools no longer followed count up to their last read. Each time also says how many pools were still followed.'),
    el('p', 'rec-p', 'Left out of the figures, and listed: pools spotted in a scan more than ', int(CONST.LATE_SCAN_MIN, 'const:LATE_SCAN_MIN'),
      ' min after the one before (the time they were spotted can be late), pools whose pool shares were burned by the time they were spotted (pump.fun pools, or a wallet burned them), pools whose pool share history is not read yet, and pools already empty when first seen.'),
    el('p', 'rec-p', 'Gaps in watching are listed with their times.'),
  ];
}

// ---------------------------------------------------------------- the pager

const pageHref = (n, hash = '#pulls') => `/record${n > 1 ? `?page=${n}` : ''}${hash}`;

// Page numbers to show: all up to 9 pages, else the first, the last and two on each side of this one.
function pageList(at, pages) {
  if (pages <= 9) return Array.from({ length: pages }, (_, i) => i + 1);
  const out = [];
  for (let n = 1; n <= pages; n++) {
    if (n === 1 || n === pages || Math.abs(n - at) <= 2) out.push(n);
    else if (out.at(-1) !== null) out.push(null);
  }
  return out;
}

function pagerKids(p, go) {
  const at = p.page;
  const pages = p.pages;
  const a = (n, label, cls, rel) => {
    const link = ui.link(pageHref(n), label, { class: cls, rel, 'aria-label': typeof label === 'string' && /^\d+$/.test(label) ? `Page ${label}` : null, data: { page: n } });
    link.addEventListener('click', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      go(n);
    });
    return link;
  };
  return [
    at > 1 ? a(at - 1, 'Newer', 'pg-step', 'prev') : el('span', 'pg-step pg-off', 'Newer'),
    at < pages ? a(at + 1, 'Older', 'pg-step', 'next') : el('span', 'pg-step pg-off', 'Older'),
    el('span', { class: 'pg-nums', data: { f: 'pulls.pages', fmt: 'pager' } }, pageList(at, pages).map((n) => (n === null
      ? el('span', 'pg-gap', '…')
      : n === at ? el('span', { class: 'pg-num pg-at', 'aria-current': 'page' }, String(n)) : a(n, String(n), 'pg-num')))),
  ];
}

// ---------------------------------------------------------------- the view

function recordView({ go }) {
  // The first screen: one sentence, the pools left out in one line, four figures and the curve.
  const head = el('span', 'rec-sub');
  const headErr = el('span', { class: 'rec-err', role: 'status' });
  const summary = el('p', 'rec-summary');
  const leftLine = el('p', 'rec-left');
  const figs = el('div', 'rec-figs');
  const kmSub = el('figcaption', 'rec-curve-t');
  const curveBox = el('div', 'rec-curve-box');
  const curveWrap = el('figure', 'rec-curve', kmSub, curveBox);
  let curve = null;
  let revealed = false;

  // One click away: the numbers by minute, and which pools are left out.
  const km = ui.table({ columns: KM_COLUMNS, key: (r) => r.t, fold: 'labels', label: 'Share of the pools pulled by each time since spotted', className: 'r-km r-keep', empty: 'No pools in the figures yet.' });
  km.table.dataset.rows = 'record.km.table';
  const next = ui.table({ columns: NEXT_COLUMNS, key: (r) => r.t, fold: 'labels', label: 'Share of the pools still followed that were pulled in the next 30 minutes', className: 'r-km r-next r-keep', empty: 'No pools in the figures yet.' });
  next.table.dataset.rows = 'record.km.next30';
  const nextP = el('p', 'rec-p');
  const note = el('p', 'footnote');
  const byMinute = fold('The numbers by minute',
    el('div', 'km-grid',
      el('div', null, el('p', 'rec-p', 'Share of the pools pulled by each time since spotted, and how many were still followed then.'), km.el),
      el('div', null, nextP, next.el)),
    note);
  const leftList = el('ul', 'left-list');
  const leftFold = fold('Which pools are left out', leftList,
    el('p', 'rec-p muted', 'Each one is listed under Left out of the figures, below. Those whose SOL left are in All pulls too, marked left out.'));

  const header = el('header', 'rec-head',
    el('h1', null, 'Track record'),
    el('p', 'rec-sub-wrap', head, headErr),
    el('div', 'rec-hero', el('div', 'rec-hero-text', summary, figs), curveWrap),
    leftLine,
    el('div', 'rec-group', byMinute, leftFold),
    ui.caption('pools spotted from the API', 'pulls read on Solana'));

  // The creators
  const creators = el('p', 'sec-lead');
  const signers = el('p', 'rec-p');
  const held = el('p', 'rec-p');
  const adds = el('p', 'rec-p');
  const wallets = el('ul', 'wallets');
  const walletsFold = fold('Wallets that made the most', wallets);
  const whoSec = section('who-h', 'The creators', creators,
    el('div', 'rec-group', fold('Who signed the pulls, in detail', signers, el('p', 'rec-p', FEE_PAYER), held, adds), walletsFold),
    ui.solanaCaption('Creators, signers and adds to the pools read on Solana, from each transaction'));

  // The pulls, 50 a page; the first 10 until the reader asks for the rest.
  const pSub = el('p', 'sec-lead');
  const apiNote = el('p', 'footnote');
  const pagers = [0, 1].map(() => {
    const info = el('span', 'pg-info');
    const links = el('span', 'pg-links');
    return { el: el('nav', { class: 'pager', 'aria-label': 'Pages of pulls' }, info, links), info, links };
  });
  const pulls = ui.table({
    columns: PULL_COLUMNS, key: (r) => `${r.pool}:${r.time}`, href: (r) => ui.checkHref(r.pool), fold: 'labels',
    label: 'Pulls and emptied pools, newest first', empty: 'No pulls on this page.', className: 'r-pulls',
    rowClass: (r) => (r.kind === 'pull' ? 'is-pull' : null),
  });
  pulls.table.dataset.rows = 'pulls.rows';
  // record.css hides the rows after the 10th (SHORT_ROWS) while the box is short.
  const pullsBox = el('div', { class: 'pulls-box is-short', id: 'pulls-rows' }, pulls.el);
  const allBtn = el('button', { type: 'button', class: 'all-btn', 'aria-controls': 'pulls-rows', 'aria-expanded': 'false' });
  let short = true;
  let rowCount = 0;
  const setShort = () => {
    pullsBox.classList.toggle('is-short', short);
    allBtn.hidden = !short || rowCount <= SHORT_ROWS;
    allBtn.setAttribute('aria-expanded', String(!short));
    pagers[1].el.hidden = short || !(pagers[1].pages > 1);
  };
  allBtn.addEventListener('click', () => {
    short = false;
    setShort();
    // The button is gone: keyboard focus moves to the first row it showed, not back to the top of the page.
    pulls.table.tBodies?.[0]?.rows[SHORT_ROWS]?.querySelector('a[href]')?.focus({ preventScroll: true });
  });
  const pullsSec = el('section', { class: 'sec', id: 'pulls', 'aria-labelledby': 'pulls-h', 'aria-busy': 'false' },
    el('h2', { id: 'pulls-h' }, 'All pulls'), pSub, pagers[0].el, pullsBox, allBtn, pagers[1].el, apiNote, ui.caption('pulls and signers read on Solana'));

  // Left out of the figures: a closed panel per reason, its count in the summary.
  const leftPanel = (id, rows, columns, label, cap) => {
    const t = ui.table({ columns, key: (r) => r.pool, href: (r) => ui.checkHref(r.pool), fold: 'labels', label, className: `r-left r-${id}` });
    t.table.dataset.rows = rows;
    const title = el('span', 'rec-more-t');
    const line = el('p', 'rec-p');
    const range = el('p', 'rec-p muted');
    const box = fold(title, line, range, t.el, ui.sourceCaption(cap));
    return { t, box, title, line, range };
  };
  const empty = leftPanel('empty', 'notCounted.seenEmpty', EMPTY_COLUMNS, 'Pools already empty when first seen', 'Money in the pool as the API showed it when first seen; SOL read on Solana.');
  const burned = leftPanel('burned', 'notCounted.lpBurned', LEFT_COLUMNS, 'Pools with burned pool shares', 'Spotting times from the API, status read on Solana.');
  const lateFlags = leftPanel('late', 'notCounted.coldStart', LEFT_COLUMNS, 'Pools spotted late', 'Spotting times from the API, pulls read on Solana.');
  const unread = leftPanel('unread', 'notCounted.lpUnread', LEFT_COLUMNS, 'Pools whose pool share history is not read yet', 'Spotting times from the API, pool shares read on Solana.');
  const ncLead = el('p', 'sec-lead');
  // One attribution for the whole section, outside the panels, so it shows when they are closed.
  const ncSec = section('nc-h', 'Left out of the figures', ncLead,
    el('div', 'rec-group', empty.box, burned.box, lateFlags.box, unread.box),
    ui.caption('money in the pools and spotting times from the API', 'SOL and pulls read on Solana'));

  // Method and data: how the record is counted, the gaps in watching, the 6 Dec study, the downloads.
  const method = el('div', 'method');
  let rule; // undefined until /api/flags answers; null if it did not
  const gapTitle = el('span', 'rec-more-t');
  const gapLine = el('p', 'rec-p');
  const gaps = ui.table({ columns: GAP_COLUMNS, key: (r) => `${r.from}:${r.to}`, fold: 'labels', label: 'Gaps in watching', className: 'r-gaps r-keep' });
  gaps.table.dataset.rows = 'watch.gaps';
  const gapFold = fold(gapTitle, gapLine, gaps.el, ui.solanaCaption('Times of this server\'s reads on Solana'));
  const tollSlot = el('div', 'toll-slot');
  const json = ui.link('/api/record', [icon('document', { size: 16 }), el('span', null, 'JSON')], { class: 'dl-a' });
  const methodSec = section('method-h', 'Method and data',
    el('div', 'rec-group', fold('How the record is counted', method), gapFold, tollSlot),
    el('p', 'dl', ui.link('/api/record.csv', [icon('download', { size: 16 }), el('span', null, 'CSV')], { class: 'dl-a', download: 'liquiditypull-record.csv' }), json),
    ui.caption('CSV: one row per spotted pool', 'JSON: this page'));

  const root = el('div', 'rec', header, whoSec, pullsSec, ncSec, methodSec);
  let tollBuilt = false;
  // Names of pools beyond this body's rows: every spotted pool (csv, from /api/record.csv) and the pools
  // still trading (flags, from /api/flags). A symbol is tagged when any two of all these pools share it.
  const names = { csv: [], flags: [] };

  function setMethod() {
    patch(method, `${rule}`, () => methodKids(rule));
  }
  setMethod();

  // The board's curve, drawn again only when its data changes; it draws itself once on screen.
  function setCurve(r) {
    const k = r.km || {};
    const sig = JSON.stringify([k.curve ?? null, k.medianMin ?? null, k.n ?? null]);
    if (curveBox._sig === sig) return;
    curveBox._sig = sig;
    curve?.destroy?.();
    curve = storyCurve(k.curve, k.medianMin, curveAria(r));
    curveBox.replaceChildren(curve);
  }

  function update(b) {
    mode = b.mode === 'replay' ? 'replay' : 'live';
    const r = b.record || {};
    const kmData = r.km || {};
    const kmRows = Array.isArray(kmData.table) ? kmData.table : [];
    const nc = r.notCounted || {};

    fill(head, headLine(b));
    headErr.textContent = '';
    fill(summary, summaryLine(r, mode));
    fill(leftLine, leftOutLine(r));
    fill(figs, r.counted?.n > 0 ? bigFigs(b) : null);
    figs.hidden = !(r.counted?.n > 0);
    fill(kmSub, kmSubLine(r));
    setCurve(r);
    if (!revealed) {
      revealed = true;
      ui.reveal(curveWrap, null, { cls: 'in', threshold: 0.3, margin: '0px' });
    }

    km.update(kmData.n > 0 ? kmRows : []);
    next.update(kmData.n > 0 && Array.isArray(kmData.next30) ? kmData.next30.filter((x) => x && Number.isFinite(x.t)) : []);
    fill(nextP, nextLead(kmData));
    fill(note, kmData.n > 0 ? kmNote(kmRows) : null);
    note.hidden = !note.childNodes.length;
    patch(leftList, JSON.stringify(nc), () => leftOutItems(r));
    leftFold.hidden = !leftTotal(r);

    fill(creators, creatorsLine(r));
    fill(signers, signersLine(r));
    fill(held, heldLine(!glossAt(r)));
    fill(adds, addsLine(r));
    adds.hidden = !adds.childNodes.length;
    patch(wallets, JSON.stringify(r.clusters?.topWallets ?? null), () => walletList(r));
    walletsFold.hidden = !wallets.childElementCount;

    if (!tollBuilt) {
      tollBuilt = true;
      fill(tollSlot, b.study && typeof b.study === 'object' ? tollBox(b.study) : fold('The recorded study', ui.stateLine('The recorded study is not available on this server.')));
    }

    const p = b.pulls || {};
    const rows = Array.isArray(p.rows) ? p.rows : [];
    const lists = b.notCounted || {};
    const dups = repeatedNames(names.csv, names.flags, rows, lists.seenEmpty, lists.lpBurned, lists.lpUnread, lists.coldStart);
    const tagged = (list) => tagNames(list, dups);
    fill(pSub, pullsSub(b));
    fill(apiNote, apiOnlyLine(p));
    apiNote.hidden = !apiNote.childNodes.length;
    for (const pg of pagers) {
      pg.pages = p.pages;
      pg.el.hidden = !(p.pages > 1);
      fill(pg.info, 'Page ', int(p.page, 'pulls.page'), ' of ', int(p.pages, 'pulls.pages'), rows.length ? [', ended ', rangeOf(rows, 'time', 'pulls.rows')] : null, '.');
      patch(pg.links, `${p.page}/${p.pages}`, () => pagerKids(p, go));
    }
    pulls.update(tagged(rows));
    rowCount = rows.length;
    fill(allBtn, `Show all ${rows.length} on this page`, icon('chevron-down', { size: 16 }));
    setShort();
    json.setAttribute('href', p.page > 1 ? `/api/record?page=${p.page}` : '/api/record');

    const n = leftTotal(r);
    fill(ncLead, n ? ['These ', fig(ui.int(n), 'record.notCounted*n', 'sum'), ` spotted ${ui.plural(n, 'pool')} are listed here, and not in the figures above.`] : 'No spotted pool is left out of the figures.');
    const se = nc.seenEmpty || {};
    const seRows = Array.isArray(lists.seenEmpty) ? lists.seenEmpty : [];
    fill(empty.title, int(se.n, 'record.notCounted.seenEmpty.n'), ' already empty when first seen');
    fill(empty.line, se.n > 0 ? ['When first seen, the API still showed ', fig(ui.usd(se.apiReserveUsd), 'record.notCounted.seenEmpty.apiReserveUsd', 'usd'), ' in ',
      se.n === 1 ? 'it' : 'them', ', but on Solana ', se.n === 1 ? 'it was' : 'they were', ' already empty. The SOL in ', int(se.vaultsRead, 'record.notCounted.seenEmpty.vaultsRead'), ' of ', int(se.n, 'record.notCounted.seenEmpty.n'), ' was read.'] : null);
    fill(empty.range, seRows.length ? ['First seen ', rangeOf(seRows, 'firstSeenAt', 'notCounted.seenEmpty'), '.'] : null);
    empty.box.hidden = !(se.n > 0) && !seRows.length;
    empty.t.update(tagged(seRows));

    const lb = nc.lpBurned || {};
    const lbRows = Array.isArray(lists.lpBurned) ? lists.lpBurned : [];
    const other = lbRows.filter((x) => x.status !== 'emptied' && x.status !== 'trading');
    const otherBy = [...new Set(other.map((x) => x.status))].map((s) => [int(other.filter((x) => x.status === s).length, `notCounted.lpBurned*status=${s}`), ` ${STATUS[s] ?? s}`]);
    fill(burned.title, int(lb.n, 'record.notCounted.lpBurned.n'), ' with burned pool shares');
    fill(burned.line, lb.n > 0 ? [joinAll([[int(lb.emptied, 'record.notCounted.lpBurned.emptied'), ' emptied by trades'], [int(lb.trading, 'record.notCounted.lpBurned.trading'), ' still trading'], ...otherBy], ', '),
      '. Their pool shares were burned by the time they were spotted: pump.fun pools, or a wallet burned them.'] : null);
    fill(burned.range, lbRows.length ? ['Spotted ', rangeOf(lbRows, 'flaggedAt', 'notCounted.lpBurned'), '.'] : null);
    burned.box.hidden = !(lb.n > 0) && !lbRows.length;
    burned.t.update(tagged(lbRows));

    // Shown only while there are some: pools with no pool shares in supply when spotted whose history is not read.
    const lu = nc.lpUnread || {};
    const luRows = Array.isArray(lists.lpUnread) ? lists.lpUnread : [];
    fill(unread.title, int(lu.n, 'record.notCounted.lpUnread.n'), ' whose pool share history is not read yet');
    fill(unread.line, 'No pool shares were in supply when they were spotted, and some were burned. Their history shows whether the rest were taken out.');
    fill(unread.range, luRows.length ? ['Spotted ', rangeOf(luRows, 'flaggedAt', 'notCounted.lpUnread'), '.'] : null);
    unread.box.hidden = !(lu.n > 0) && !luRows.length;
    unread.t.update(tagged(luRows));

    const cs = nc.coldStart || {};
    const csRows = Array.isArray(lists.coldStart) ? lists.coldStart : [];
    fill(lateFlags.title, int(cs.n, 'record.notCounted.coldStart.n'), ' spotted late');
    fill(lateFlags.line, cs.n > 0 ? ['The scan ran more than ', int(CONST.LATE_SCAN_MIN, 'const:LATE_SCAN_MIN'), ' min after the one before, as after a server start, so the time they were spotted can be late. ', lateLine(r)] : null);
    fill(lateFlags.range, csRows.length ? ['Spotted ', rangeOf(csRows, 'flaggedAt', 'notCounted.coldStart'), '.'] : null);
    lateFlags.box.hidden = !(cs.n > 0) && !csRows.length;
    lateFlags.t.update(tagged(csRows));

    const w = b.watch || {};
    const gapRows = (Array.isArray(w.gaps) ? w.gaps : []).filter((g) => g && Number.isFinite(g.from) && Number.isFinite(g.to)).sort((x, y) => y.from - x.from);
    fill(gapTitle, !Number.isFinite(w.since) ? 'Gaps in watching' : gapRows.length ? [int(gapRows.length, 'watch.gaps*count'), ` ${ui.plural(gapRows.length, 'gap')} in watching`] : 'No gaps in watching');
    const gapRule = ['A gap: no completed read on Solana for more than ', int(CONST.GAP_S, 'const:GAP_S'), ' s.'];
    // The record can start before this watch did (records carried over from v1): gaps before it are not known.
    const before = Number.isFinite(w.since) && Number.isFinite(r.from) && w.since > r.from
      ? [' Gaps before then are not known: the record starts ', dayTime(r.from, 'record.from'), '.'] : null;
    fill(gapLine, gapRule, ' ', !Number.isFinite(w.since) ? 'The watch has not run yet.'
      : gapRows.length ? ['Since the watch started on ', dayTime(w.since, 'watch.since'), gapRows.length === 1 ? ', the gap started ' : ', they started ', rangeOf(gapRows, 'from', 'watch.gaps'), '.',
        gapRows.length >= CONST.MAX_GAPS ? [' The server keeps the latest ', int(CONST.MAX_GAPS, 'const:MAX_GAPS'), '.'] : null, before]
        : ['None since the watch started on ', dayTime(w.since, 'watch.since'), '.', before]);
    gaps.update(gapRows);
  }

  return {
    el: root,
    update,
    setRule(v) {
      rule = v;
      setMethod();
    },
    // New names to compare ('csv' or 'flags'): true when the symbols that repeat may have changed.
    setNames(kind, list) {
      const next = (Array.isArray(list) ? list : []).filter((x) => x && x.pool).map((x) => ({ pool: x.pool, symbol: x.symbol ?? null }));
      if (JSON.stringify(next) === JSON.stringify(names[kind])) return false;
      names[kind] = next;
      return true;
    },
    busy(on) {
      pullsSec.setAttribute('aria-busy', String(on));
      pullsSec.classList.toggle('is-busy', on);
    },
    // The reader asked for another page: show its rows in full.
    showAll() {
      short = false;
      setShort();
    },
    failed(e, since) {
      headErr.textContent = `Not updated since ${ui.utcTime(since, { seconds: true })}: ${e.message}`;
    },
    pullsTop: () => document.getElementById('pulls'),
  };
}

// ---------------------------------------------------------------- scroll

// A refresh keeps what the reader looks at in place: the first heading, line or table row still on
// screen is measured before and after, and the page scrolls by the difference (style.css turns the
// browser's own scroll anchoring off).
function scrollAnchors(scope) {
  if (window.scrollY <= 0) return null;
  const out = [];
  for (const e of scope.querySelectorAll('h2, p, tr[data-key]')) {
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

// ---------------------------------------------------------------- render

const pageFromUrl = () => {
  const n = Number(new URLSearchParams(location.search).get('page'));
  return Number.isInteger(n) && n >= 1 && n <= 999_999 ? n : 1;
};

export async function render(root, ctx) {
  ui.setTitle('Track record');
  // ui.poll calls fetch(String(src)) on every round, so the page asked for can change between rounds.
  const src = { page: pageFromUrl(), toString() { return this.page > 1 ? `/api/record?page=${this.page}` : '/api/record'; } };
  let shown = false;
  let last = null;
  let lastOkAt = null;
  let rule;
  let moved = false; // the reader asked for another page: scroll to the table when it arrives
  // For the page test: the body the page shows now, and the rule from /api/flags.
  Object.defineProperty(root, 'recordData', { configurable: true, get: () => ({ record: last, rule }) });

  // A page already asked for (on its way or shown) is not asked again: a second click while it loads
  // adds no history entry and no request.
  const go = (n, push = true) => {
    if (n === src.page) return;
    src.page = n;
    moved = true;
    if (push) history.pushState({ page: n }, '', pageHref(n));
    view.busy(true);
    view.showAll();
    poller.now();
  };
  const view = recordView({ go });

  // A reply for a page the reader has left is dropped; past the last page the API sends the last one.
  const wanted = (b) => {
    const got = b?.pulls?.page;
    if (!Number.isFinite(got) || got === src.page) return true;
    if (Number.isFinite(b.pulls.pages) && src.page > b.pulls.pages && got === b.pulls.pages) {
      src.page = got;
      history.replaceState(history.state, '', pageHref(got, location.hash));
      return true;
    }
    return false;
  };

  // Names from outside this body: drawn again in place, keeping what the reader looks at.
  const setNames = (kind, list) => {
    if (!view.setNames(kind, list) || !shown || !last) return;
    const keep = scrollAnchors(view.el);
    view.update(last);
    keepScroll(keep);
  };
  // The names of every spotted pool come from /api/record.csv, so a symbol on two pools is tagged on every
  // page of pulls, not only when both are on this one. Read after the first body, and in live again once
  // more pools were spotted, at most every 10 min. Until it answers, or if it fails, this body's rows and
  // the pools still trading are compared.
  let namesFor = null;
  let namesAt = -Infinity;
  let namesBusy = false;
  const readNames = async (b) => {
    const spotted = (b.record?.counted?.n ?? 0) + leftTotal(b.record);
    if (namesBusy || spotted === namesFor || Date.now() - namesAt < NAMES_MS) return;
    namesBusy = true;
    namesAt = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30_000);
    try {
      const res = await fetch('/api/record.csv', { cache: 'no-store', signal: ctrl.signal });
      if (!res.ok) return;
      const list = csvNames(await res.text());
      namesFor = spotted;
      setNames('csv', list);
    } catch {
      // the names on this page are compared until the next try
    } finally {
      clearTimeout(timer);
      namesBusy = false;
    }
  };

  const poller = ui.poll(src, {
    every: REFRESH_MS,
    until: (b) => b?.mode === 'replay',
    onData(b) {
      if (!wanted(b)) return;
      ui.clock.set(b.now, b.mode); // the day of each time and the 'ago' count from the server's clock
      last = b;
      lastOkAt = b.now;
      const keep = shown && !moved ? scrollAnchors(view.el) : null;
      if (!shown) root.replaceChildren(view.el);
      view.update(b);
      view.busy(false);
      if (keep) keepScroll(keep);
      if ((!shown && location.hash === '#pulls') || moved) view.pullsTop()?.scrollIntoView({ block: 'start' });
      shown = true;
      moved = false;
      readNames(b);
    },
    onError(e) {
      view.busy(false);
      if (!shown) root.replaceChildren(ui.stateLine(`The record could not be read. ${e.message} Trying again in ${ui.duration(ui.retryWait(e, REFRESH_MS))}.`, { error: true }));
      else view.failed(e, lastOkAt);
    },
  });

  window.addEventListener('popstate', () => go(pageFromUrl(), false));

  ui.fetchJson('/api/flags').then(
    (b) => {
      rule = typeof b?.rule === 'string' ? b.rule : null;
      view.setRule(rule);
      setNames('flags', b?.flags);
    },
    () => {
      rule = null;
      view.setRule(null);
    },
  );
}
