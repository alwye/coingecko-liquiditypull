// Page parts that need elements (public/ui.js, check.js), run in Node with a small stand-in for the DOM:
// enough of createElement for el() to build them, and their text and links to be read back.
import test from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';

const UI = new URL('../public/ui.js', import.meta.url).href;
if (module.registerHooks) module.registerHooks({ resolve: (spec, ctx, next) => next(spec === '/ui.js' ? UI : spec, ctx) });
else module.register(`data:text/javascript,${encodeURIComponent(`export const resolve = (s, c, n) => n(s === '/ui.js' ? ${JSON.stringify(UI)} : s, c);`)}`);
// Loaded before the stand-in exists, so app.js does not start a page.
const ui = await import('../public/ui.js');
const check = await import('../public/check.js');
const app = await import('../public/app.js');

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
globalThis.document = { createElement: (tag) => new FakeEl(tag), addEventListener() {}, hidden: false };

const REPO = 'https://github.com/alwye/coingecko-liquiditypull';

test('footer: a Source link to the repo, opened in a new tab without a referrer, next to the attribution', () => {
  const f = ui.footer();
  assert.equal(f.textContent, 'Powered by Coingecko API · Pool, vault, LP mint and transaction reads from Solana · For bots: /api/flags · Source · Not advice.');
  const a = f.links().find((x) => x.textContent === 'Source');
  assert.deepEqual([a.attributes.href, a.attributes.target, a.attributes.rel], [REPO, '_blank', 'noopener noreferrer']);
  assert.equal(f.links().find((x) => x.textContent === 'Coingecko API').attributes.href, 'https://www.coingecko.com/en/api/');
});

test('links out: the repo and its Run it and trading test sections are allowed; other GitHub pages and plain http are not', () => {
  assert.deepEqual({ ...ui.SOURCE }, { url: REPO, runIt: `${REPO}#run-it`, tradeTest: `${REPO}#can-you-trade-them` });
  for (const u of [REPO, `${REPO}#run-it`, `${REPO}#can-you-trade-them`, 'https://www.coingecko.com/en/api/', 'https://solscan.io/tx/abc', 'https://www.geckoterminal.com/solana/pools/abc']) assert.equal(ui.outAllowed(u), true, u);
  for (const u of ['https://github.com/alwye', `${REPO}/issues`, 'https://github.com/alwye/coingecko-liquiditypull-x', `http://github.com/alwye/coingecko-liquiditypull`, `${REPO}#limits`, 'https://www.coingecko.com/', 'not a url']) assert.equal(ui.outAllowed(u), false, u);
  assert.throws(() => ui.outLink('https://github.com/alwye', 'x'), /not an allowed site/);
});

test('replay refusal: "Run it in the README" opens the README\'s Run it section; the offered pool opens its check', () => {
  const ADAM = 'gccDVggCUZCDF2fVaU7YbVgUz6z2KWAX4nExj7hS8aS';
  const sentence = 'Not in this replay. It checks only the 2,034 pools in the recording, their tokens and their makers. Try a pulled one: Adamtoshi. A live check of any address needs your own Coingecko API key: see Run it in the README.';
  const p = document.createElement('p');
  p.append(...check.replayLine({ sentence, example: { address: ADAM, symbol: 'Adamtoshi' } }));
  assert.equal(p.textContent, sentence);
  const links = p.links();
  assert.deepEqual(links.map((a) => [a.textContent, a.attributes.href, a.attributes.target ?? null]), [
    ['Adamtoshi', `/check/${ADAM}`, null],
    ['Run it in the README', `${REPO}#run-it`, '_blank'],
  ]);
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

// Miami G20 in the 12 Dec replay: flagged 14:28:39, pool made 14:09:42, recording ended 14:36:40 UTC.
test('board: in replay a flag\'s age counts to the end of the recording; live it says "ago"', async () => {
  const end = Date.parse('2026-12-12T14:36:40.947Z');
  const r = { flaggedAt: Date.parse('2026-12-12T14:28:39Z'), createdAt: Date.parse('2026-12-12T14:09:42Z'), status: 'trading' };
  const cell = (m) => {
    const p = document.createElement('p');
    p.append(...app.flaggedCell(r, m));
    const flat = (x) => x.replace(/\u00a0/g, ' ');
    const age = p.childNodes[1].childNodes.find((x) => typeof x !== 'string' && /pool-age/.test(x.className));
    return { text: flat(p.textContent), age: flat(age.textContent), cls: age.className };
  };
  ui.clock.set(end, 'replay');
  // The pool's age on its own line (.own-line), with no separator.
  assert.deepEqual(cell('replay'), { text: '14:28 UTC8 min before the endpool 27 min old', age: 'pool 27 min old', cls: 'wide pool-age own-line' });
  ui.clock.set(end, 'live');
  const live = cell('live');
  assert.match(live.text, /^14:28 UTC\d+ min ago · pool \d+ min old$/);
  assert.equal(live.cls, 'wide pool-age');
  const css = (await import('node:fs')).readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css.slice(0, css.indexOf('@media')), /\.t-trading \.own-line \{ display: block; \}/);
});
