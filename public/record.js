// The record page, /record (bead toll-8bg.15): how every flag ended. Everything comes from /api/record
// (the record summary, one page of 50 pulls, the pools left out, the watch gaps and the recorded toll
// study); the flag rule in the method comes from /api/flags. app.js calls render(root, ctx) once; the
// page then reads /api/record again every 30 s and patches what changed, keeping the scroll position,
// the open panels and the focus.
//
// Every figure sits in an element tagged data-f="<where it is in the JSON>" and data-fmt="<how it is
// written>". A path starts at the /api/record body ('record.km.medianMin'), at a table row ('row.solOut':
// the row whose key is the tr's data-key, in the list named by the table's data-rows), at /api/flags
// ('flags.rule') or at a counting constant in src/ ('const:EMPTY'). The page test reads these and
// compares each figure with the JSON.
import * as ui from '/ui.js';

const { el, DASH } = ui;
const MIN = 60_000;
const REFRESH_MS = 30_000;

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
const V1_PULL = "Found in the API's liquidity events (before the 10 s watch started). Its transaction was not read on Solana.";

// A value in percent exactly as the study gives it, signed: -9.6 → '−9.6%', 0.9 → '+0.9%'.
function pctExact(p) {
  if (!Number.isFinite(p)) return DASH;
  return `${p < 0 ? '−' : p > 0 ? '+' : ''}${String(Math.abs(p))}%`;
}

// Half pulled by: whole minutes, one decimal under a minute.
const medianText = (m) => (m < 1 ? m.toFixed(1) : String(Math.round(m)));

// A Show/Hide button for a panel; the panel keeps its state through refreshes.
function toggle(panel, what) {
  const btn = el('button', { type: 'button', class: 'show-btn', 'aria-controls': panel.id });
  const set = (open) => {
    panel.hidden = !open;
    btn.textContent = open ? 'Hide' : 'Show';
    btn.setAttribute('aria-expanded', String(open));
    btn.setAttribute('aria-label', `${open ? 'Hide' : 'Show'} ${what}`);
  };
  btn.addEventListener('click', () => set(panel.hidden));
  set(!panel.hidden);
  return btn;
}

// A node's children from nested arrays of strings and nodes; empty parts are skipped.
const fill = (node, ...kids) => node.replaceChildren(...kids.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false && x !== ''));

// Rebuilds a node's children only when sig changes, so links and buttons inside keep their focus.
function patch(node, sig, build) {
  if (node._sig === sig) return;
  node._sig = sig;
  fill(node, build());
}

const section = (id, title, ...kids) => el('section', { class: 'sec', 'aria-labelledby': id }, el('h2', { id }, title), ...kids);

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

const symbolLink = (r) => ui.link(ui.checkHref(r.pool), r.symbol || ui.short(r.mint || r.pool), {
  class: 'sym', title: r.mint ? `Mint ${r.mint}` : `Pool ${r.pool}`, data: { f: r.symbol ? 'row.symbol' : r.mint ? 'row.mint' : 'row.pool', fmt: r.symbol ? 'text' : 'addr' },
});

function tokenCell(r) {
  if (!r.mint) return el('div', 'tok', symbolLink(r));
  const a = ui.addr(r.mint, { what: 'mint' });
  const short = a.querySelector('.addr');
  if (short) Object.assign(short.dataset, { f: 'row.mint', fmt: 'addr' });
  return el('div', 'tok', symbolLink(r), a);
}

const KM_COLUMNS = [
  { label: 'Time after the flag', cls: 'c-t', cell: (r) => [int(r.t, 'row.t'), ' min'] },
  {
    label: 'Pulled by then', num: true,
    cell: (r) => (Number.isFinite(r.pulled) ? pct(r.pulled, 'row.pulled') : el('span', { class: 'muted', title: 'No pool was followed this long yet.', data: { f: 'row.pulled', fmt: 'pct' } }, DASH)),
  },
  { label: 'Pools still followed then', num: true, cell: (r) => int(r.atRisk, 'row.atRisk') },
];

const NOT_COUNTED = { lpBurned: 'LP burned', lpUnread: 'LP history not read', coldStart: 'late flag', seenEmpty: 'empty when first seen' };
const SHAPES = { withdraw: 'Withdraw', 'withdraw + sell': 'Withdraw + swap', 'in steps': 'In steps', 'sold out': 'Sold out' };

function flagToPull(r) {
  const m = r.minutesToPull;
  const main = !Number.isFinite(m) ? null : m < 0 ? fig('before the flag', 'row.minutesToPull', 'neg', 'words') : minutes(m, 'row.minutesToPull');
  const why = NOT_COUNTED[r.notCountedReason];
  if (!main && !why) return null;
  return [main ?? el('span', 'muted', DASH), why ? el('span', { class: 'muted words', title: `Not counted in the record: ${why}` }, ' · not counted') : null];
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
  { label: 'Flagged (UTC)', num: true, cls: 'c-flagged', cell: (r) => cellTime(r.flaggedAt, 'row.flaggedAt') },
  { label: 'Pulled (UTC)', num: true, cls: 'c-pulled', cell: pulledTime },
  { label: 'Flag to pull', num: true, cls: 'c-ftp', cell: flagToPull },
  { label: 'SOL out', num: true, cls: 'c-solout', cell: (r) => (Number.isFinite(r.solOut) ? fig(ui.sol(r.solOut), 'row.solOut', 'sol') : null) },
  { label: 'Signed by', cls: 'c-signer', cell: signedBy },
  { label: 'How', cls: 'c-how', cell: (r) => (r.shape ? fig(SHAPES[r.shape] ?? r.shape, 'row.shape', 'shape', '') : null) },
  // Folded, the label says 'after the block' and the value is only the time.
  { label: 'Seen', phoneLabel: 'Seen after the block', cls: 'c-seen', cell: (r) => (Number.isFinite(r.seenAfterMs) ? el('span', 'mono', fig(seenAfter(r.seenAfterMs), 'row.seenAfterMs', 'ms'), el('span', 'wide', ' after the block')) : null) },
  { label: 'Tx', cls: 'c-tx', cell: (r) => (r.sig ? ui.solscanLink('tx', r.sig, 'Solscan', { class: 'tx', title: `Transaction ${r.sig} on Solscan`, data: { f: 'row.sig', fmt: 'sig' } }) : null) },
];

const EMPTY_COLUMNS = [
  { label: 'Token', cls: 'c-tok', cell: tokenCell },
  { label: 'API reserve at first sight', num: true, cell: (r) => (Number.isFinite(r.apiReserveUsd) ? fig(ui.usd(r.apiReserveUsd), 'row.apiReserveUsd', 'usd') : null) },
  { label: 'SOL in vault', num: true, cell: (r) => (Number.isFinite(r.solInVault) ? fig(ui.sol(r.solInVault), 'row.solInVault', 'sol') : el('span', 'muted', 'not read')) },
  { label: 'First seen (UTC)', num: true, cell: (r) => cellTime(r.firstSeenAt, 'row.firstSeenAt') },
];

const STATUS = { trading: 'trading', quiet: 'quiet', pulled: 'pulled', emptied: 'emptied by trades', stopped: 'no longer followed' };

const LEFT_COLUMNS = [
  { label: 'Token', cls: 'c-tok', cell: tokenCell },
  { label: 'Flagged (UTC)', num: true, cell: (r) => cellTime(r.flaggedAt, 'row.flaggedAt') },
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
        const tone = r.id === 'foresight' ? 'mono muted' : 'mono';
        const out = [fig(usdExact(r.totalUsd), `${p}.totalUsd`, 'usdx', tone)];
        if (r.lostToLaterPulls > 0 && Number.isFinite(r.totalUsdLaterPulls)) {
          out.push(el('span', 'toll-sub', '(', fig(usdExact(r.totalUsdLaterPulls), `${p}.totalUsdLaterPulls`, 'usdx', 'mono'),
            Number.isFinite(later) ? [' counting the ', int(later, 'study.sample.laterPulls.pools'), ' later pulls'] : ' counting the later pulls', ')'));
        } else if (r.openInLaterPulls > 0) {
          out.push(el('span', 'toll-sub', '(not counting the later pulls of ', int(r.openInLaterPulls, `${p}.openInLaterPulls`), ' open positions)'));
        }
        return out;
      },
    },
  ];
}

// 'after 5 min, mean −9.6%, median +0.9%, 7 of 57 wiped out'
function buyPart(x) {
  const p = `study.buyAtFlag[exitMin=${x.exitMin}]`;
  return ['after ', int(x.exitMin, `${p}.exitMin`), ' min, mean ', fig(pctExact(x.meanPct), `${p}.meanPct`, 'pctx'), ', median ', fig(pctExact(x.medianPct), `${p}.medianPct`, 'pctx'),
    ', ', int(x.wipedOut, `${p}.wipedOut`), ' of ', int(x.n, `${p}.n`), ' wiped out'];
}

// 'the report said −$1,338', from a corrected figure's reportSaid.
function reportSaid(rs, p) {
  if (!rs || typeof rs !== 'object') return null;
  const said = [];
  if (Number.isFinite(rs.totalUsdLaterPulls)) said.push(fig(usdExact(rs.totalUsdLaterPulls), `${p}.reportSaid.totalUsdLaterPulls`, 'usdx'), ' counting the later pulls');
  else if (Number.isFinite(rs.medianUsd)) said.push('a median of ', fig(usdExact(rs.medianUsd, { signed: false, cents: false }), `${p}.reportSaid.medianUsd`, 'usdx'));
  else if (Number.isFinite(rs.pools)) said.push(int(rs.pools, `${p}.reportSaid.pools`), ' pools');
  else if (typeof rs.text === 'string') said.push(text(rs.text, `${p}.reportSaid.text`));
  if (!said.length) return null;
  return [' Corrected by the reviewer: the report said ', said, rs.note ? ['. ', text(rs.note, `${p}.reportSaid.note`)] : null,
    rs.source ? [' (', text(rs.source, `${p}.reportSaid.source`, 'mono src'), ')'] : null, '.'];
}

// One source note: what it is for, the study's note, its source and the reviewer's verdict.
function sourceItem(what, obj, p) {
  if (!obj || typeof obj !== 'object' || !obj.source) return null;
  return el('li', null,
    el('span', 'src-what', what), ': ',
    obj.note && p !== 'study.foresight' ? [text(obj.note, `${p}.note`), ' '] : null,
    'Source: ', text(obj.source, `${p}.source`, 'mono src'), '.',
    obj.verdict ? [' Reviewed: ', text(obj.verdict, `${p}.verdict`, 'mono src'), '.'] : null,
    obj.corrected ? reportSaid(obj.reportSaid, p) : null);
}

function sourceList(s, shownRules, buyRows, whyRows) {
  const f = s.sources?.fields || {};
  const items = [
    sourceItem('Sample', s.sample, 'study.sample'),
    sourceItem('Later pulls', s.sample?.laterPulls, 'study.sample.laterPulls'),
    f.paperLine ? el('li', null, el('span', 'src-what', 'First line'), ': Source: ', text(f.paperLine, 'study.sources.fields.paperLine', 'mono src'), '.') : null,
    f.answer ? el('li', null, el('span', 'src-what', 'Answer'), ': Source: ', text(f.answer, 'study.sources.fields.answer', 'mono src'), '.') : null,
    ...shownRules.map((r) => sourceItem(text(r.rule, `${rulePath(r)}.rule`), r, rulePath(r))),
    f.buyAtFlagLead ? el('li', null, el('span', 'src-what', 'Holding the token, method'), ': Source: ', text(f.buyAtFlagLead, 'study.sources.fields.buyAtFlagLead', 'mono src'), '.') : null,
    ...buyRows.map((x) => sourceItem(['Holding the token, after ', int(x.exitMin, `study.buyAtFlag[exitMin=${x.exitMin}].exitMin`), ' min'], x, `study.buyAtFlag[exitMin=${x.exitMin}]`)),
    ...whyRows.map((x) => sourceItem(text(x.text, `study.why[id=${x.id}].text`), { ...x, note: null }, `study.why[id=${x.id}]`)),
  ].filter(Boolean);
  const src = s.sources || {};
  return [
    el('p', null, src.root ? ['Sources are paths under ', text(src.root, 'study.sources.root', 'mono src'), '. '] : null, src.format ? [text(src.format, 'study.sources.format'), ' '] : null, src.reviewed ? text(src.reviewed, 'study.sources.reviewed') : null),
    el('ul', 'src-list', items),
  ];
}

function tollBox(s) {
  const rules = (Array.isArray(s.exitRules) ? s.exitRules : []).filter((r) => r && r.onRecord);
  const shown = s.foresight ? [...rules, { ...s.foresight, id: 'foresight' }] : rules;
  const later = s.sample?.laterPulls?.pools;
  const t = ui.table({ columns: tollColumns(later), rows: shown, key: (r) => r.id, fold: 'labels', label: 'Exit rules of the recorded paper test', className: 'r-toll r-keep', rowClass: (r) => (r.id === 'foresight' ? 'is-foresight' : null) });
  t.table.dataset.rows = 'toll';
  const buyRows = (Array.isArray(s.buyAtFlag) ? s.buyAtFlag : []).filter((x) => x && x.onRecord);
  const whyRows = (Array.isArray(s.why) ? s.why : []).filter((x) => x && x.onRecord);
  const lp = s.sample?.laterPulls;
  const day = Date.parse(s.date);
  const sourcesPanel = el('details', 'sources', el('summary', null, 'Sources and notes for each figure'), sourceList(s, shown, buyRows, whyRows));
  return section('toll-h', [text(s.title || 'Can an outsider collect the toll?', 'study.title', ''), ' ', el('span', 'h-sub', text(s.label || 'Recorded study', 'study.label', ''), Number.isFinite(day) ? [', ', fig(ui.utcDay(day), 'study.date', 'date', '')] : null)],
    el('div', 'toll',
      el('p', 'toll-paper', text(s.paperLine, 'study.paperLine')),
      s.answer ? el('p', 'toll-answer', text(s.answer, 'study.answer')) : null,
      t.el,
      lp && Number.isFinite(lp.pools) ? el('p', 'footnote', 'The ', int(lp.pools, 'study.sample.laterPulls.pools'), ' later pulls: ', lp.note ? text(lower(lp.note), 'study.sample.laterPulls.note') : 'pools pulled after the data ended.') : null,
      buyRows.length ? el('p', 'toll-line', s.buyAtFlagLead ? text(s.buyAtFlagLead, 'study.buyAtFlagLead') : 'Holding the token from the flag instead', ': ', joinAll(buyRows.map(buyPart), '; '), '.') : null,
      whyRows.length ? el('p', 'toll-line', 'Why: ', s.whyLead ? [text(s.whyLead, 'study.whyLead'), ' '] : null, joinAll(whyRows.map((x) => text(x.text, `study.why[id=${x.id}].text`)), ' ')) : null,
      sourcesPanel,
      ui.caption('recorded study: every figure in this box comes from the study in /api/record')));
}

// ---------------------------------------------------------------- text of the sections

function headLine(b) {
  const r = b.record || {};
  const start = Number.isFinite(r.from) ? ['Every pool flagged since ', dayTime(r.from, 'record.from', { year: true }), ', and how it ended. '] : 'No pool flagged yet. ';
  if (b.mode === 'replay') return [start, 'Replay of recorded data: the record as of ', dayTime(b.now, 'now'), '.'];
  return [start, 'Updated live. Last update ', fig(ui.utcTime(b.now), 'now', 'time'), ' (', el('span', { data: { f: 'now', fmt: 'ago' } }, ui.agoSpan(b.now)), ').'];
}

function summaryLine(r) {
  const c = r.counted || {};
  const rule = ' (made by a wallet, flagged in an on-time scan).';
  if (!(c.n > 0)) return ['No pools flagged while trading yet', rule];
  const parts = [[int(c.pulled, 'record.counted.pulled', 'fig'), ' pulled'], [int(c.trading, 'record.counted.trading', 'fig'), ' trading']];
  if (c.quiet > 0) parts.push([int(c.quiet, 'record.counted.quiet', 'fig'), ' quiet (no trade for an hour)']);
  if (c.emptied > 0) parts.push([int(c.emptied, 'record.counted.emptied', 'fig'), ' emptied by trades']);
  if (c.stopped > 0) parts.push([int(c.stopped, 'record.counted.stopped', 'fig'), ' no longer followed']);
  return [int(c.n, 'record.counted.n', 'fig'), ` ${ui.plural(c.n, 'pool')} flagged while trading`, rule, ' ', joinAll(parts, ', '), '.',
    c.chainUnknown > 0 ? [' ', int(c.chainUnknown, 'record.counted.chainUnknown'), ' not read on Solana yet.'] : null];
}

function kmSubLine(r) {
  const km = r.km || {};
  if (!Number.isFinite(r.from) || !(km.n > 0)) return ['Kaplan-Meier, n=', int(km.n ?? 0, 'record.km.n'), '.'];
  return ['Kaplan-Meier, n=', int(km.n, 'record.km.n'), ' pools flagged ', dayTime(r.from, 'record.from'), ' to ', dayTime(r.to, 'record.to'), ', each counted from its flag.'];
}

function halfLine(km) {
  if (!(km.n > 0)) return null;
  const m = km.medianMin;
  if (!Number.isFinite(m)) return 'Fewer than half were pulled so far, so there is no half-pulled time yet.';
  return ['Half pulled by ', fig(medianText(m), 'record.km.medianMin', 'minr', 'fig'), ' min.'];
}

function nextLine(km) {
  const rows = (Array.isArray(km.next30) ? km.next30 : []).filter((x) => x && Number.isFinite(x.t));
  if (!rows.length || !(km.n > 0)) return null;
  const p = (x) => `record.km.next30[t=${x.t}]`;
  const blank = rows.some((x) => !Number.isFinite(x.rate));
  return ['Of pools still trading ', joinAll(rows.map((x) => int(x.t, `${p(x)}.t`)), ' / '), ' min after the flag, ',
    joinAll(rows.map((x) => pct(x.rate, `${p(x)}.rate`)), ' / '), ' were pulled in the next ', int(CONST.WINDOW_MIN, 'const:WINDOW_MIN'), ' minutes (',
    joinAll(rows.map((x) => int(x.atRisk, `${p(x)}.atRisk`)), ' / '), ' at risk).',
    blank ? [' A dash: fewer than ', int(CONST.MIN_AT_RISK, 'const:MIN_AT_RISK'), ' were at risk.'] : null];
}

function kmNote(r, kmRows) {
  const cl = r.clusters || {};
  const unknown = kmRows.some((x) => !Number.isFinite(x.pulled)) ? ' A dash: no pool was followed that long yet.' : '';
  const base = `Kaplan-Meier: pools still trading count as not yet pulled, and pools no longer followed count up to their last read.${unknown}`;
  if (!(cl.wallets > 0)) return [base, ' No wallet made more than one of the counted pools.'];
  return [base, ' Pools are not independent: ', int(cl.wallets, 'record.clusters.wallets'), ` ${ui.plural(cl.wallets, 'wallet')} made `,
    int(cl.pools, 'record.clusters.pools'), ' of the ', int(r.counted?.n, 'record.counted.n'), ' counted pools.'];
}

// The wallets that made the most counted pools, each a link to its check: 'DxxV…L5qS (18)'.
function walletList(r) {
  const top = Array.isArray(r.clusters?.topWallets) ? r.clusters.topWallets : [];
  if (!top.length) return null;
  return [el('span', null, 'Wallets that made the most counted pools:'),
    ...top.map((w, i) => el('span', 'nowrap',
      ui.link(ui.checkHref(w.wallet), ui.short(w.wallet), { class: 'addr-link', title: `Check wallet ${w.wallet}`, data: { f: `record.clusters.topWallets.${i}.wallet`, fmt: 'addr' } }),
      ui.copyButton(w.wallet, { what: 'wallet' }),
      ' (', int(w.pools, `record.clusters.topWallets.${i}.pools`), ')'))];
}

function lateLine(r) {
  const n = r.notCounted?.coldStart?.n;
  const w = r.withLate || {};
  if (!(n > 0)) return 'No flags from late scans to add.';
  return ['With the ', int(n, 'record.notCounted.coldStart.n'), ` late-scan ${ui.plural(n, 'flag')}: n=`, int(w.n, 'record.withLate.n'), ', ',
    Number.isFinite(w.medianMin) ? ['half by ', fig(medianText(w.medianMin), 'record.withLate.medianMin', 'minr'), ' min'] : 'fewer than half pulled so far', '.'];
}

function signersLine(r) {
  const s = r.signers || {};
  const fee = " The API's tx_from_address can be a separate fee payer, so it is not used. Counted pools are not picked by who holds their LP tokens, so a pull by a wallet they were moved to would count as another wallet.";
  if (!(s.pulls > 0)) return ['No counted pulls in the record yet.', fee];
  if (!(s.read > 0)) return ['None of the ', int(s.pulls, 'record.signers.pulls'), ' counted pulls has been read on Solana yet.', fee];
  const all = s.read >= s.pulls;
  return [int(s.byCreator, 'record.signers.byCreator', 'fig'), ' of ', all ? null : 'the ', int(s.read, 'record.signers.read', 'fig'),
    all ? ' counted pulls were' : ' counted pulls read so far were', ' signed by the wallet that made the pool, read from each pull transaction on Solana.',
    all ? null : [' ', int(s.read, 'record.signers.read'), ' of ', int(s.pulls, 'record.signers.pulls'), ' are read.'],
    s.otherWallet > 0 ? [' ', int(s.otherWallet, 'record.signers.otherWallet', 'fig'), ` ${ui.plural(s.otherWallet, 'was', 'were')} signed by another wallet.`] : null,
    fee];
}

function addsLine(r) {
  const a = r.outsideAdds || {};
  if (!(r.counted?.n > 0)) return 'Liquidity added by other wallets: no counted pools yet.';
  return ['Liquidity added by other wallets: ',int(a.adds, 'record.outsideAdds.adds', 'fig'), ' in the ', int(a.poolsRead, 'record.outsideAdds.poolsRead'), ' of ',
    int(r.counted?.n, 'record.counted.n'), ' counted pools whose liquidity history was read on Solana from their creation. The others were read from their flag on, so adds before the flag are not seen.'];
}

function pullsSub(b) {
  const p = b.pulls || {};
  const r = b.record || {};
  if (!(p.total > 0)) return 'No flagged pool has been pulled or emptied yet.';
  // v1's pulls from the API's liquidity events, never read on Solana (only bodies that count them say so)
  const apiOnly = p.apiOnly > 0
    ? [' ', int(p.apiOnly, 'pulls.apiOnly'), ` of the pulls ${p.apiOnly === 1 ? 'was' : 'were'} found in the API's liquidity events (before the 10 s watch started), not read on Solana.`]
    : '';
  return [int(p.total, 'pulls.total'), ` flagged ${ui.plural(p.total, 'pool')} whose liquidity left: `, int(p.pulls, 'pulls.pulls'), ' pulled and ', int(p.emptied, 'pulls.emptied'),
    ' emptied by trades.', apiOnly, ' Pools flagged ', dayTime(r.from, 'record.from'), ' to ', dayTime(r.to, 'record.to'), ', newest first, ', int(p.perPage, 'pulls.perPage'),
    ' a page. A row marked not counted is listed but left out of the figures above.'];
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
  const head = el('span', 'rec-sub');
  const headErr = el('span', { class: 'rec-err', role: 'status' });
  const summary = el('p', 'rec-summary');
  const header = el('header', 'rec-head', el('h1', null, 'Track record'), el('p', 'rec-sub-wrap', head, headErr), summary,
    ui.caption('flags from the API, pulls read on Solana'));

  // How fast flagged pools are pulled
  const kmSub = el('p', 'sub');
  const km = ui.table({ columns: KM_COLUMNS, key: (r) => r.t, fold: 'labels', label: 'Share of counted pools pulled by each time after the flag', className: 'r-km r-keep', empty: 'No pools in the record yet.' });
  km.table.dataset.rows = 'record.km.table';
  const half = el('p', 'rec-half');
  const next = el('p', 'rec-line');
  const note = el('p', 'footnote');
  const wallets = el('div', 'wallets');
  const late = el('p', 'rec-line');
  const kmSec = section('km-h', 'How fast flagged pools are pulled', kmSub, km.el, half, next, note, wallets, late, ui.caption('flag times from the API, pulls read on Solana'));

  // Can an outsider collect the toll? (built once: the study does not change)
  const tollSlot = el('div', 'toll-slot');

  // Who pulled
  const signers = el('p', 'rec-line');
  const adds = el('p', 'rec-line');
  const whoSec = section('who-h', 'Who pulled', signers, adds, ui.solanaCaption('Signers and liquidity adds read on Solana, from each transaction'));

  // The pulls, 50 a page
  const pSub = el('p', 'sub');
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
  const pullsSec = el('section', { class: 'sec', id: 'pulls', 'aria-labelledby': 'pulls-h', 'aria-busy': 'false' },
    el('h2', { id: 'pulls-h' }, 'All pulls'), pSub, pagers[0].el, pulls.el, pagers[1].el, ui.caption('pulls and signers read on Solana'));

  // Not counted: a line with the count, a line with the UTC range and Show, and the table. Every list
  // starts closed, as the board's already-empty list does.
  const leftOut = (id, rows, columns, label, open, cap) => {
    const t = ui.table({ columns, key: (r) => r.pool, href: (r) => ui.checkHref(r.pool), fold: 'labels', label, className: `r-left r-${id}` });
    t.table.dataset.rows = rows;
    const panel = el('div', { class: 'left-panel', id: `left-${id}`, hidden: !open }, t.el, ui.sourceCaption(cap));
    const line = el('p', 'left-line');
    const range = el('span');
    const btn = toggle(panel, label);
    return { t, panel, line, range, btn, sub: el('p', 'left-sub', range, ' ', btn) };
  };
  const empty = leftOut('empty', 'notCounted.seenEmpty', EMPTY_COLUMNS, 'pools already empty when first seen', false, 'Reserve from the API at first sight, vaults read on Solana.');
  const burned = leftOut('burned', 'notCounted.lpBurned', LEFT_COLUMNS, 'pools with burned LP', false, 'Flags from the API, status read on Solana.');
  const lateFlags = leftOut('late', 'notCounted.coldStart', LEFT_COLUMNS, 'pools flagged in a late scan', false, 'Flags from the API, pulls read on Solana.');
  const unread = leftOut('unread', 'notCounted.lpUnread', LEFT_COLUMNS, 'pools whose LP history is not read yet', false, 'Flags from the API, LP read on Solana.');
  const gapLine = el('p', 'left-line');
  const gaps = ui.table({ columns: GAP_COLUMNS, key: (r) => `${r.from}:${r.to}`, fold: 'labels', label: 'Gaps in watching', className: 'r-gaps r-keep' });
  gaps.table.dataset.rows = 'watch.gaps';
  const gapPanel = el('div', 'left-panel', gaps.el, ui.solanaCaption('Times of this server\'s reads on Solana'));
  // One attribution for the whole section, outside the panels, so it shows when they are closed or empty;
  // the panels name their sources without it.
  const ncSec = section('nc-h', 'Not counted',
    el('p', 'sub', 'Listed here and left out of every figure above.'),
    ...[empty, burned, unread, lateFlags].flatMap((x) => [x.line, x.sub, x.panel]), gapLine, gapPanel,
    ui.caption('reserve and flag times from the API; vaults, pulls and watch gaps read on Solana'));

  // How the record is counted
  const method = el('p', 'method');
  const methodSec = section('method-h', 'How the record is counted', method);
  let rule; // undefined until /api/flags answers; null if it did not

  // Download
  const json = ui.link('/api/record', 'JSON');
  const dl = el('section', { class: 'sec dl', 'aria-label': 'Download' },
    el('p', 'more', 'Download ', ui.link('/api/record.csv', 'CSV', { download: 'tollbooth-record.csv' }), ' · ', json),
    ui.caption('CSV: one row per flagged pool; JSON: this page'));

  const root = el('div', 'rec', header, kmSec, whoSec, pullsSec, ncSec, tollSlot, methodSec, dl);
  let tollBuilt = false;

  // The toll box sits after 'Not counted' (page spec item 7); on phones it comes right after the
  // Kaplan-Meier section. The node moves, so the reading and tab order follow what is shown.
  const phone = window.matchMedia(ui.PHONE);
  const placeToll = () => (phone.matches ? kmSec : ncSec).after(tollSlot);
  placeToll();
  phone.addEventListener('change', placeToll);

  function setMethod() {
    const lead = typeof rule === 'string' && rule ? ['The rule: ', text(rule, 'flags.rule'), ' ']
      : rule === null ? 'The flag rule is in /api/flags. ' : 'The flag rule: reading it from /api/flags. ';
    patch(method, `${rule}`, () => [
      lead,
      'Only pools made by a wallet count, timed from their flag. A pool is pulled at the block of the withdraw that leaves its SOL vault under ',
      pct(CONST.EMPTY, 'const:EMPTY'), ' of its peak since the flag. Signed by the creator: the wallet that made the pool is among that transaction\'s signers. ',
      'Timing is Kaplan-Meier: pools still trading count as not yet pulled, pools no longer followed count up to their last read, and each time shows how many pools were still followed. ',
      'Flags from a scan more than ', int(CONST.LATE_SCAN_MIN, 'const:LATE_SCAN_MIN'), ' min after the previous one are late. Late flags, pools whose LP was burned by the flag (pump.fun pools, or a wallet burned it), pools whose LP history is not read yet and pools already empty when first seen are listed, not counted. ',
      'Gaps in watching are listed with their times.',
    ]);
  }
  setMethod();

  function update(b) {
    mode = b.mode === 'replay' ? 'replay' : 'live';
    const r = b.record || {};
    const kmData = r.km || {};
    const kmRows = Array.isArray(kmData.table) ? kmData.table : [];

    fill(head, headLine(b));
    headErr.textContent = '';
    fill(summary, summaryLine(r));

    fill(kmSub, kmSubLine(r));
    km.update(kmData.n > 0 ? kmRows : []);
    fill(half, halfLine(kmData));
    patch(next, JSON.stringify([kmData.n, kmData.next30 ?? null]), () => nextLine(kmData));
    patch(note, JSON.stringify([r.clusters ?? null, r.counted?.n, kmData.n, kmRows.map((x) => Number.isFinite(x.pulled))]), () => (kmData.n > 0 ? kmNote(r, kmRows) : null));
    for (const line of [half, next, note]) line.hidden = !line.childNodes.length;
    patch(wallets, JSON.stringify(r.clusters?.topWallets ?? null), () => walletList(r));
    wallets.hidden = !wallets.childElementCount;
    fill(late, lateLine(r));

    if (!tollBuilt) {
      tollBuilt = true;
      fill(tollSlot, b.study && typeof b.study === 'object' ? tollBox(b.study) : section('toll-h', 'Can an outsider collect the toll?', ui.stateLine('The recorded study is not available on this server.')));
    }

    fill(signers, signersLine(r));
    fill(adds, addsLine(r));

    const p = b.pulls || {};
    const rows = Array.isArray(p.rows) ? p.rows : [];
    fill(pSub, pullsSub(b));
    for (const pg of pagers) {
      pg.el.hidden = !(p.pages > 1);
      fill(pg.info, 'Page ', int(p.page, 'pulls.page'), ' of ', int(p.pages, 'pulls.pages'), rows.length ? [', ended ', rangeOf(rows, 'time', 'pulls.rows')] : null, '.');
      patch(pg.links, `${p.page}/${p.pages}`, () => pagerKids(p, go));
    }
    pulls.update(rows);
    json.setAttribute('href', p.page > 1 ? `/api/record?page=${p.page}` : '/api/record');

    const nc = r.notCounted || {};
    const lists = b.notCounted || {};
    const se = nc.seenEmpty || {};
    const seRows = Array.isArray(lists.seenEmpty) ? lists.seenEmpty : [];
    fill(empty.line, 'Already empty on Solana when first seen: ', int(se.n, 'record.notCounted.seenEmpty.n', 'fig'),
      se.n > 0 ? [' (the API showed ', fig(ui.usd(se.apiReserveUsd), 'record.notCounted.seenEmpty.apiReserveUsd', 'usd'), ' of reserve; ', int(se.vaultsRead, 'record.notCounted.seenEmpty.vaultsRead'), ` ${ui.plural(se.vaultsRead, 'vault')} read).`] : '.');
    fill(empty.range, seRows.length ? [ui.plural(seRows.length, 'Pool', 'Pools'), ' first seen ', rangeOf(seRows, 'firstSeenAt', 'notCounted.seenEmpty'), '.'] : null);
    empty.sub.hidden = !seRows.length;
    empty.panel.classList.toggle('no-rows', !seRows.length);
    empty.t.update(seRows);

    const lb = nc.lpBurned || {};
    const lbRows = Array.isArray(lists.lpBurned) ? lists.lpBurned : [];
    const other = lbRows.filter((x) => x.status !== 'emptied' && x.status !== 'trading');
    const otherBy = [...new Set(other.map((x) => x.status))].map((s) => [int(other.filter((x) => x.status === s).length, `notCounted.lpBurned*status=${s}`), ` ${STATUS[s] ?? s}`]);
    fill(burned.line, 'Pools with burned LP: ', int(lb.n, 'record.notCounted.lpBurned.n', 'fig'),
      lb.n > 0 ? [' (', joinAll([[int(lb.emptied, 'record.notCounted.lpBurned.emptied'), ' emptied by trades'], [int(lb.trading, 'record.notCounted.lpBurned.trading'), ' trading'], ...otherBy], ', '), ').'] : '.');
    fill(burned.range, lbRows.length ? ['Flagged ', rangeOf(lbRows, 'flaggedAt', 'notCounted.lpBurned'), '.'] : null);
    burned.sub.hidden = !lbRows.length;
    burned.panel.classList.toggle('no-rows', !lbRows.length);
    burned.t.update(lbRows);

    // Shown only while there are some: pools with no LP in supply at the flag whose LP history is not read.
    const lu = nc.lpUnread || {};
    const luRows = Array.isArray(lists.lpUnread) ? lists.lpUnread : [];
    fill(unread.line, 'LP history not read yet: ', int(lu.n, 'record.notCounted.lpUnread.n', 'fig'),
      ' (no LP tokens in supply at the flag and some burned; the history shows whether the rest was withdrawn).');
    unread.line.hidden = !(lu.n > 0);
    fill(unread.range, luRows.length ? ['Flagged ', rangeOf(luRows, 'flaggedAt', 'notCounted.lpUnread'), '.'] : null);
    unread.sub.hidden = !luRows.length;
    unread.panel.classList.toggle('no-rows', !luRows.length);
    unread.t.update(luRows);

    const cs = nc.coldStart || {};
    const csRows = Array.isArray(lists.coldStart) ? lists.coldStart : [];
    fill(lateFlags.line, 'Flagged in a late scan: ', int(cs.n, 'record.notCounted.coldStart.n', 'fig'),
      ' (the scan ran more than ', int(CONST.LATE_SCAN_MIN, 'const:LATE_SCAN_MIN'), ' min after the previous one, as after a server start, so the flag time can be late).');
    fill(lateFlags.range, csRows.length ? ['Flagged ', rangeOf(csRows, 'flaggedAt', 'notCounted.coldStart'), '.'] : null);
    lateFlags.sub.hidden = !csRows.length;
    lateFlags.panel.classList.toggle('no-rows', !csRows.length);
    lateFlags.t.update(csRows);

    const w = b.watch || {};
    const gapRows = (Array.isArray(w.gaps) ? w.gaps : []).filter((g) => g && Number.isFinite(g.from) && Number.isFinite(g.to)).sort((x, y) => y.from - x.from);
    const gapRule = [' (no completed read on Solana for more than ', int(CONST.GAP_S, 'const:GAP_S'), ' s)'];
    // The record can start before this watch did (records carried over from v1): gaps before it are not known.
    const before = Number.isFinite(w.since) && Number.isFinite(r.from) && w.since > r.from
      ? [' Gaps before then are not known: the record starts ', dayTime(r.from, 'record.from'), '.'] : null;
    fill(gapLine, !Number.isFinite(w.since) ? ['Gaps in watching', gapRule, ': the watch has not run yet.']
      : gapRows.length ? ['Gaps in watching', gapRule, ' since the watch started on ', dayTime(w.since, 'watch.since'), ': ', int(gapRows.length, 'watch.gaps*count', 'fig'),
        gapRows.length >= CONST.MAX_GAPS ? [' (the server keeps the latest ', int(CONST.MAX_GAPS, 'const:MAX_GAPS'), ')'] : null, ', starting ', rangeOf(gapRows, 'from', 'watch.gaps'), '.', before]
        : ['Gaps in watching', gapRule, ' since the watch started on ', dayTime(w.since, 'watch.since'), ': none.', before]);
    gapPanel.hidden = !gapRows.length;
    gaps.update(gapRows);
  }

  return {
    el: root,
    update,
    setRule(v) {
      rule = v;
      setMethod();
    },
    busy(on) {
      pullsSec.setAttribute('aria-busy', String(on));
      pullsSec.classList.toggle('is-busy', on);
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

  const poller = ui.poll(src, {
    every: REFRESH_MS,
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
    },
    () => {
      rule = null;
      view.setRule(null);
    },
  );
}
