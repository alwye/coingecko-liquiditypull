// Page parts that need elements (public/ui.js, check.js), run in Node with a small stand-in for the DOM:
// enough of createElement for el() to build them, and their text and links to be read back.
import test from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';

const PUB = new URL('../public/', import.meta.url).href;
// The pages import each other as '/ui.js', '/icons.js', '/story.js': served from public/.
const PAGE = /^\/[a-z]+\.js$/;
if (module.registerHooks) module.registerHooks({ resolve: (spec, ctx, next) => next(PAGE.test(spec) ? PUB + spec.slice(1) : spec, ctx) });
else module.register(`data:text/javascript,${encodeURIComponent(`export const resolve = (s, c, n) => n(/^\\/[a-z]+\\.js$/.test(s) ? ${JSON.stringify(PUB)} + s.slice(1) : s, c);`)}`);
// Loaded before the stand-in exists, so app.js does not start a page.
const ui = await import('../public/ui.js');
const check = await import('../public/check.js');
const app = await import('../public/app.js');
const story = await import('../public/story.js');

class FakeNode {}
class FakeEl extends FakeNode {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.attributes = {};
    this.dataset = {};
    this.className = '';
  }
  append(...kids) {
    this.childNodes.push(...kids);
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  addEventListener() {}
  get textContent() {
    return this.childNodes.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v) {
    this.childNodes = [String(v)];
  }
  // Every <a> inside, in order.
  links() {
    return this.childNodes.flatMap((c) => (typeof c === 'string' ? [] : [...(c.tagName === 'A' ? [c] : []), ...c.links()]));
  }
}
globalThis.Node = FakeNode;
globalThis.document = { createElement: (tag) => new FakeEl(tag), createElementNS: (ns, tag) => new FakeEl(tag), addEventListener() {}, hidden: false };

const REPO = 'https://github.com/alwye/coingecko-liquiditypull';

test('footer: the sources, the links out (method and source in a new tab without a referrer), and Not advice', () => {
  const f = ui.footer();
  assert.equal(f.textContent, 'Liquidity PullPowered by Coingecko APIPumpSwap pools, read on Solana every 10 secondsRecordCSVToken listJSONMethodSourceNot advice.');
  const a = f.links().find((x) => x.textContent === 'Source');
  assert.deepEqual([a.attributes.href, a.attributes.target, a.attributes.rel], [REPO, '_blank', 'noopener noreferrer']);
  assert.equal(f.links().find((x) => x.textContent === 'Method').attributes.href, `${REPO}/blob/main/docs/METHOD.md`);
  assert.equal(f.links().find((x) => x.textContent === 'Coingecko API').attributes.href, 'https://www.coingecko.com/en/api/');
  assert.deepEqual(f.links().filter((x) => x.attributes.href?.startsWith('/')).map((x) => x.attributes.href), ['/record', '/api/record.csv', '/api/flags.txt', '/api/flags']);
  // The board says Not advice in its trading section, so its footer does not repeat it.
  assert.equal(ui.footer({ board: true }).textContent, 'Liquidity PullPowered by Coingecko APIPumpSwap pools, read on Solana every 10 secondsRecordCSVToken listJSONMethodSource');
});

test('links out: the repo, its method doc and its Run it and trading test sections are allowed; other GitHub pages and plain http are not', () => {
  assert.deepEqual({ ...ui.SOURCE }, { url: REPO, runIt: `${REPO}#run-it`, tradeTest: `${REPO}#can-you-trade-them` });
  for (const u of [REPO, `${REPO}/blob/main/docs/METHOD.md`, `${REPO}#run-it`, `${REPO}#can-you-trade-them`, 'https://www.coingecko.com/en/api/', 'https://solscan.io/tx/abc', 'https://www.geckoterminal.com/solana/pools/abc']) assert.equal(ui.outAllowed(u), true, u);
  for (const u of ['https://github.com/alwye', `${REPO}/issues`, 'https://github.com/alwye/coingecko-liquiditypull-x', `http://github.com/alwye/coingecko-liquiditypull`, `${REPO}#limits`, 'https://www.coingecko.com/', 'not a url']) assert.equal(ui.outAllowed(u), false, u);
  assert.throws(() => ui.outLink('https://github.com/alwye', 'x'), /not an allowed site/);
});

test('replay refusal: "Run it in the README" opens the README\'s Run it section; the offered pool opens its check', () => {
  const ADAM = 'gccDVggCUZCDF2fVaU7YbVgUz6z2KWAX4nExj7hS8aS';
  const sentence = 'Not in this replay. It checks only the 2,034 pools in the recording, their tokens and their creators. Try a pulled one: Adamtoshi. A live check of any address needs your own Coingecko API key: see Run it in the README.';
  const p = document.createElement('p');
  p.append(...check.replayLine({ sentence, example: { address: ADAM, symbol: 'Adamtoshi' } }));
  assert.equal(p.textContent, sentence);
  const links = p.links();
  assert.deepEqual(links.map((a) => [a.textContent, a.attributes.href, a.attributes.target ?? null]), [
    ['Adamtoshi', `/check/${ADAM}`, null],
    ['Run it in the README', `${REPO}#run-it`, '_blank'],
  ]);
});

// The check page's source tags: the plain word, in sans; the read time, with its day, only in the title.
test('check: a fact\'s source is one plain word, its read time in the title', () => {
  const tag = check.sourceTag({ source: 'Coingecko API', at: Date.parse('2026-12-12T14:33:42Z') });
  assert.equal(tag.textContent, 'Coingecko API');
  assert.equal(tag.className, 'ck-src');
  assert.equal(tag.attributes.title, 'Read 12 Dec 14:33:42 UTC');
  // Not read in replay: no time, so no title.
  const none = check.sourceTag({ source: 'Not read in replay', at: null });
  assert.deepEqual([none.textContent, none.getAttribute('title')], ['Not read in replay', null]);
});

// A short wallet in the check's text links to its check, and its Copy button comes after the full stop or
// comma that follows it, so no comma floats after the button. The stand-in gets classList for this test only.
test('check: "Made by the wallet FRYD…KK36." puts Copy after the full stop; a pull by another wallet reads the same way', () => {
  const proto = Object.getPrototypeOf(document.createElement('p'));
  Object.defineProperty(proto, 'classList', { configurable: true, get() { return { add: (c) => { this.className = `${this.className} ${c}`.trim(); }, remove() {} }; } });
  try {
    const W = 'FRYDD9uBzTAUudjtPMtBhv3jjrYsZAFvJ55EQzE1KK36';
    const kids = check.factParts('Made by the wallet FRYD…KK36.', { pool: { creator: W } });
    const kinds = kids.flat().map((x) => (typeof x === 'string' ? x : x.tagName === 'A' ? `<a ${x.attributes.href}>${x.textContent}</a>` : `<${x.tagName.toLowerCase()} ${x.className}>`));
    assert.deepEqual(kinds, ['Made by the wallet ', `<a /check/${W}>FRYD…KK36</a>`, '.', '<button copy copy-inl>']);
    // Mid-sentence, the comma goes before Copy too.
    const mid = check.factParts('Pull transaction 2iHZ…qDzx, signed by FRYD…KK36, ABCD.', { pool: { creator: W } }).flat();
    assert.deepEqual(mid.filter((x) => typeof x === 'string'), ['Pull transaction 2iHZ…qDzx, signed by ', ',', ' ABCD.']);
    // The timeline row of a pull by another wallet: the wallet, its comma, then Copy.
    const at = Date.parse('2026-12-07T03:09:50Z');
    const pull = { at, seenAt: at + 7302, sig: 'S1', byCreator: false, signers: [W], solOut: 1278.43, shape: 'withdraw', followUps: [] };
    const rec = { pool: { status: 'pulled', walletMade: true, flaggedAt: at - 25 * 60_000, pull }, liq: [{ kind: 'remove', sig: 'S1', at, byCreator: false, signers: [W], lpShare: 0.97, withdraw: true, solOut: 1278.43 }] };
    const row = check.timelineRows(rec).find((r) => r.key === 'tx:S1');
    const p = document.createElement('p');
    p.append(...row.text.flat(3).filter((x) => x !== '' && x != null));
    assert.equal(p.textContent.replace(/ /g, ' ').replace('Copied', ''), 'Pulled by the wallet FRYD…KK36, not its creator: 97% of its pool shares, 1,278 SOL out, in one transaction. The app saw it 7 s later.');
  } finally {
    delete proto.classList;
  }
});

test('404 page: "the board" links to /', () => {
  const line = app.notFoundLine();
  assert.equal(line.textContent, 'No page here. Go to the board.');
  assert.deepEqual(line.links().map((a) => [a.textContent, a.attributes.href]), [['the board', '/']]);
});

// style.css: the phone block (max-width: 680px) puts the board's Show button on its own line, so its 44 px
// tap height does not stretch the line of the sentence it follows.
test('phone: the Show button after the already-empty line sits on its own line', async () => {
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const at = css.indexOf('@media (max-width: 680px)');
  assert.ok(at > 0);
  const rule = /\.show-btn \{([^}]*)\}/.exec(css.slice(at));
  assert.ok(rule, 'a .show-btn rule in the phone block');
  assert.match(rule[1], /display: block;/);
  assert.match(rule[1], /min-height: 44px;/);
  // Wide screens keep it inline, after the sentence.
  assert.doesNotMatch(/\.show-btn \{([^}]*)\}/.exec(css.slice(0, at))[1], /display:/);
});

test('icons: Solscan and GeckoTerminal links show the site\'s icon, with the label for screen readers and the tooltip', () => {
  const a = ui.solscanLink('tx', 'SIG1', null, { title: 'Pull transaction on Solscan' });
  assert.deepEqual([a.attributes.href, a.attributes['aria-label'], a.attributes.title, a.attributes.target], ['https://solscan.io/tx/SIG1', 'Pull transaction on Solscan', 'Pull transaction on Solscan', '_blank']);
  assert.equal(a.childNodes[0].tagName, 'IMG');
  assert.deepEqual([a.childNodes[0].attributes.src, a.childNodes[0].attributes.alt], ['/solscan.png', '']);
  const g = ui.geckoLink('POOL1');
  assert.deepEqual([g.attributes.href, g.attributes['aria-label'], g.childNodes[0].attributes.src], ['https://www.geckoterminal.com/solana/pools/POOL1', 'On GeckoTerminal', '/geckoterminal.png']);
  // With text: a plain link (a short address).
  assert.equal(ui.solscanLink('account', 'ACC1', 'ACC1…').textContent, 'ACC1…');
});

test('status pill: replay says the span; the top bar has Record, For bots and Check', () => {
  assert.equal(ui.replayLabel({ from: Date.parse('2026-12-06T04:52:31Z'), to: Date.parse('2026-12-12T14:36:40Z') }), 'Replay of 6–12 Dec');
  assert.equal(ui.replayLabel({ from: Date.parse('2026-11-30T04:52:31Z'), to: Date.parse('2026-12-02T14:36:40Z') }), 'Replay of 30 Nov–2 Dec');
  assert.equal(ui.replayLabel(null), 'Replay');
  const bar = ui.topBar('/record');
  assert.deepEqual(bar.links().map((x) => [x.textContent, x.attributes.href]), [['Liquidity Pull', '/'], ['Record', '/record'], ['For bots', '/#bots']]);
  assert.equal(bar.links()[1].attributes['aria-current'], 'page');
});

// The record page's first screen (public/record.js) on the 12 Dec replay: the record summary as
// /api/record gives it, and the pools in the recording.
async function recordReplay() {
  const fs = await import('node:fs');
  const { loadSnapshot, ReplayStore } = await import('../src/replay.js');
  const { summary } = await import('../src/record.js');
  const dir = new URL('../replay/', import.meta.url);
  const file = fs.readdirSync(dir).find((f) => /^record-.*\.json\.gz$/.test(f));
  const snap = loadSnapshot(new URL(file, dir).pathname);
  const pools = new ReplayStore(snap).all();
  return { record: summary(pools, snap.meta.to), pools };
}
// The text of some page parts, and the data-f paths of the figures in them.
const said = (parts) => ui.el('p', null, parts).textContent.replace(/ /g, ' ');
const paths = (parts) => {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.dataset?.f) out.push(n.dataset.f);
    (n.childNodes || []).forEach(walk);
  };
  walk(ui.el('p', null, parts));
  return out;
};

test('record: the first screen says in plain words which pools the figures hold and which they leave out (built)', async () => {
  const rec = await import('../public/record.js');
  const { record: r, pools } = await recordReplay();
  assert.equal(said(rec.summaryLine(r, 'replay')), '1,905 pools spotted from 6 to 12 Dec are in the figures: 1,897 pulled, 8 still trading when the recording ended.');
  assert.equal(said(rec.summaryLine(r, 'live')), '1,905 pools spotted since 6 Dec are in the figures: 1,897 pulled, 8 still trading.');
  assert.deepEqual(paths(rec.summaryLine(r, 'replay')), ['record.counted.n', 'record.from', 'record.to', 'record.counted.pulled', 'record.counted.trading']);
  // The line under it names what is left out, so the figures add up to every spotted pool (All pulls lists them all).
  assert.equal(said(rec.leftOutLine(r)), 'The figures leave out 129 other spotted pools: already empty when first seen, with burned pool shares (LP tokens) or spotted late.');
  const nc = r.notCounted;
  assert.equal(nc.seenEmpty.n + nc.lpBurned.n + nc.coldStart.n + nc.lpUnread.n, 129);
  assert.equal(r.counted.n + 129, pools.length);
  assert.equal(said(rec.kmSubLine(r)), 'Share of the 1,905 pools pulled, by time since spotted.');
  assert.equal(rec.curveAria(r), 'Share of the 1,905 pools pulled, by time since spotted: half by 40 min, 71% by 1 h, 90% by 2 h, 94% by 3 h.');
});

test('record: the first screen\'s words when there is little to say, and with other states (built)', async () => {
  const rec = await import('../public/record.js');
  const from = Date.parse('2026-12-06T04:52:31Z');
  assert.equal(said(rec.summaryLine({}, 'live')), 'No spotted pools are in the figures yet.');
  assert.equal(said(rec.leftOutLine({})), 'No spotted pool is left out of the figures.');
  assert.equal(said(rec.kmSubLine({})), 'No pools in the figures yet.');
  assert.equal(rec.curveAria({ km: { n: 3, medianMin: null, curve: [] } }), 'Share of the 3 pools pulled, by time since spotted.');
  // Every state the record counts is named; the pools still trading come last.
  const counted = { n: 10, pulled: 6, emptied: 1, stopped: 0, quiet: 1, trading: 2 };
  assert.equal(said(rec.summaryLine({ from, to: from + 3600_000, counted }, 'live')), '10 pools spotted since 6 Dec are in the figures: 6 pulled, 1 emptied by trades, 1 quiet (no trade for an hour), 2 still trading.');
  assert.equal(said(rec.summaryLine({ from, to: from + 3600_000, counted: { n: 1, pulled: 1, trading: 0 } }, 'replay')), '1 pool spotted on 6 Dec is in the figures: 1 pulled, 0 still trading when the recording ended.');
  assert.equal(said(rec.summaryLine({ from: Date.parse('2026-11-30T10:00:00Z'), to: from, counted }, 'replay')).slice(0, 47), '10 pools spotted from 30 Nov to 6 Dec are in th');
  // With no burned pool shares, the first reason that names pool shares says what they are.
  assert.equal(said(rec.leftOutLine({ notCounted: { coldStart: { n: 1 }, lpUnread: { n: 2 }, lpBurned: { n: 0 } } })),
    'The figures leave out 3 other spotted pools: spotted late or whose pool share (LP token) history is not read yet.');
  assert.equal(said(rec.leftOutLine({ notCounted: { seenEmpty: { n: 1 } } })), 'The figures leave out 1 other spotted pool: already empty when first seen.');
});

// A name more than one spotted pool carries gets the start of its pool address, as on the board (story.js
// symOf), counted over every pool in /api/record.csv: the Miami G20 still trading at the end and the one
// pulled 35 s after it was spotted no longer read as the same pool.
test('record: a symbol on more than one spotted pool gets the first 4 characters of its pool address (built)', async () => {
  const rec = await import('../public/record.js');
  const { csv } = await import('../src/record.js');
  const { pools } = await recordReplay();
  const names = rec.csvNames(csv(pools, { replay: true }));
  assert.equal(names.length, pools.length);
  const dups = rec.repeatedNames(names);
  const miami = pools.filter((p) => p.symbol === 'Miami G20');
  assert.ok(miami.length > 1 && dups.has('Miami G20'));
  const trading = miami.find((p) => p.status === 'trading');
  const pulled = miami.find((p) => p.status === 'pulled');
  const [a, b] = rec.tagNames([{ pool: trading.pool, symbol: 'Miami G20' }, { pool: pulled.pool, symbol: 'Miami G20' }], dups);
  assert.equal(a.symTag, trading.pool.slice(0, 4));
  assert.equal(b.symTag, pulled.pool.slice(0, 4));
  assert.notEqual(a.symTag, b.symTag);
  // A symbol only one pool carries, or a row with no symbol, keeps its plain name.
  const once = names.find((x) => x.symbol && !dups.has(x.symbol));
  assert.deepEqual(rec.tagNames([once, { pool: 'P', symbol: null }], dups), [once, { pool: 'P', symbol: null }]);
  // Only a symbol shared by two pools repeats: the same pool in two lists is one pool.
  assert.deepEqual([...rec.repeatedNames([{ pool: 'P1', symbol: 'X' }], [{ pool: 'P1', symbol: 'X' }, { pool: 'P2', symbol: 'Y' }])], []);
  assert.deepEqual([...rec.repeatedNames([{ pool: 'P1', symbol: 'X' }], null, [{ pool: 'P2', symbol: 'X' }])], ['X']);

  // The link: the name keeps its own text (row.symbol), the tag is muted beside it and says why.
  const link = rec.symbolLink({ pool: trading.pool, mint: trading.baseMint, symbol: 'Miami G20', symTag: a.symTag });
  assert.equal(link.textContent, `Miami G20 ${a.symTag}`);
  assert.equal(link.className, 'sym has-tag');
  const [name, , tag] = link.childNodes;
  assert.deepEqual([name.textContent, name.dataset.f, name.dataset.fmt], ['Miami G20', 'row.symbol', 'text']);
  assert.deepEqual([tag.textContent, tag.className, tag.dataset.f, tag.dataset.fmt], [a.symTag, 'sym-tag', 'row.pool', 'start4']);
  assert.equal(tag.title, `Pool ${trading.pool}. More than one spotted pool is named Miami G20.`);
  const plain = rec.symbolLink({ pool: trading.pool, mint: trading.baseMint, symbol: 'Miami G20' });
  assert.deepEqual([plain.textContent, plain.className, plain.childNodes.length], ['Miami G20', 'sym', 1]);
  // With no symbol, the short mint and no tag.
  assert.equal(rec.symbolLink({ pool: trading.pool, mint: trading.baseMint, symbol: null, symTag: 'x' }).textContent, ui.short(trading.baseMint));
});

test('record: the CSV is read cell by cell, quotes and the formula guard included', async () => {
  const rec = await import('../public/record.js');
  assert.deepEqual(rec.parseCsv('a,b\r\n"x, ""y""","line\nbreak"\n,\n'), [['a', 'b'], ['x, "y"', 'line\nbreak'], ['', '']]);
  assert.deepEqual(rec.parseCsv('a,b'), [['a', 'b']]);
  assert.deepEqual(rec.parseCsv(''), []);
  // src/record.js puts a ' before a symbol that starts with = + - or @: the name compared is the symbol itself.
  const text = 'pool,mint,symbol,attribution\nP1,M1,\'=SUM,"Powered by Coingecko API, replay"\nP2,M2,\'Q,x\nP3,M3,,x\n';
  assert.deepEqual(rec.csvNames(text), [{ pool: 'P1', symbol: '=SUM' }, { pool: 'P2', symbol: "'Q" }, { pool: 'P3', symbol: null }]);
  assert.deepEqual(rec.csvNames('not,a,record\n1,2,3\n'), []);
  assert.deepEqual(rec.csvNames(null), []);
});

// The board's #how frames (public/story.js): in Traded the red wallet is labelled 'creator', as in Made, and
// 'traders' sits by a blue trader dot, not under the wallet.
test('story: the Traded frame names the creator\'s wallet and puts "traders" by the trader dots', () => {
  const texts = (fig) => {
    const out = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (n.tagName === 'TEXT') out.push({ text: n.textContent, x: Number(n.attributes.x), y: Number(n.attributes.y) });
      (n.childNodes || []).forEach(walk);
    };
    walk(fig);
    return out;
  };
  const made = texts(story.frame('made', 'Made'));
  const traded = texts(story.frame('traded', 'Traded'));
  const creator = made.find((x) => x.text === 'creator');
  assert.deepEqual(traded.find((x) => x.text === 'creator'), creator);
  // The wallet sits at the top left (x 8 to 28, y 8 to 26); the trader dots at (12|108, 52|104).
  const tr = traded.find((x) => x.text === 'traders');
  assert.ok(tr.y > 104 && tr.x > 60, JSON.stringify(tr));
  assert.equal(texts(story.frame('pulled', 'Pulled')).length, 0);
});

// The For bots strip shows the token list's name, not its path; the link and the copied link stay the same.
test('story: the For bots chip reads "Token list" and links the plain-text list', () => {
  const span = story.botsLinks({ botsChip: 'Token list' });
  assert.deepEqual(span.links().map((a) => [a.textContent, a.attributes.href]), [['Token list', '/api/flags.txt'], ['JSON', '/api/flags']]);
  assert.doesNotMatch(span.textContent, /flag/i);
});

// The chart's top line (public/ui.js placeLabels): 'Spotted' and each marker's label right of its line, or
// left when the right side is taken; one with no room either side is left out.
test('chart: marker labels go beside their line without covering Spotted or each other', () => {
  const at = (items, opts) => ui.placeLabels(items, { width: 600, charW: 6, ...opts }).map((l) => [l.text, l.x, l.anchor]);
  // Far apart: both to the right of their lines.
  assert.deepEqual(at([{ x: 100, text: 'Spotted' }, { x: 400, text: 'Pulled' }]), [['Spotted', 104, 'start'], ['Pulled', 404, 'start']]);
  // The pull 20 px after the spot: its label goes left of its line instead... unless that covers Spotted too.
  assert.deepEqual(at([{ x: 300, text: 'Spotted' }, { x: 320, text: 'Pulled' }]), [['Spotted', 304, 'start']]);
  assert.deepEqual(at([{ x: 300, text: 'Spotted' }, { x: 260, text: 'Pulled' }]), [['Spotted', 304, 'start'], ['Pulled', 256, 'end']]);
  // At the right edge a label flips to the left of its line.
  assert.deepEqual(at([{ x: 590, text: 'Pulled' }]), [['Pulled', 586, 'end']]);
  // The unit's label on the same line is kept clear, with a 6 px gap.
  assert.deepEqual(at([{ x: 60, text: 'Pulled' }], { taken: [[0, 54]] }), [['Pulled', 64, 'start']]);
  assert.deepEqual(at([{ x: 60, text: 'Pulled' }], { taken: [[0, 60]] }), []);
});
