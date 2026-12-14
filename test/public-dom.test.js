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
