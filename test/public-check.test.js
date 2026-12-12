// The check page's timeline wording (public/check.js), run in Node. The page imports '/ui.js' as the browser
// serves it; a resolve hook points that at public/ui.js. Neither module touches the DOM when loaded, and the
// rows tested here are text only.
import test from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';

const UI = new URL('../public/ui.js', import.meta.url).href;
if (module.registerHooks) module.registerHooks({ resolve: (spec, ctx, next) => next(spec === '/ui.js' ? UI : spec, ctx) });
else module.register(`data:text/javascript,${encodeURIComponent(`export const resolve = (s, c, n) => n(s === '/ui.js' ? ${JSON.stringify(UI)} : s, c);`)}`);
const { timelineRows } = await import('../public/check.js');
const { tileTexts } = await import('../public/app.js');

// The page puts a no-break space between a number and its unit (ui.js NBSP).
const flat = (x) => (Array.isArray(x) ? x.map(flat).join('') : x == null ? '' : String(x)).replace(/\u00a0/g, ' ');
const T0 = Date.parse('2026-12-11T06:00:00Z');

test('timeline: an LP burn says no SOL left the pool only when none left the vault in that transaction (built)', () => {
  const burn = { kind: 'remove', byCreator: true, lpShare: 0.03, lpDelta: -3, withdraw: false };
  const rec = {
    pool: { status: 'trading', walletMade: true, flaggedAt: T0 + 60_000 },
    liq: [
      { ...burn, sig: 'burnOnly', at: T0, solBefore: null, solAfter: null, solOut: null }, // the vault is not in the transaction
      { ...burn, sig: 'burnBuy', at: T0 + 1000, solBefore: 100, solAfter: 101, solOut: -1 }, // SOL came in
      { ...burn, sig: 'burnSell', at: T0 + 2000, solBefore: 100, solAfter: 97.5, solOut: 2.5 }, // a sell in the same transaction
    ],
  };
  const text = Object.fromEntries(timelineRows(rec).filter((r) => r.key.startsWith('tx:')).map((r) => [r.key.slice(3), flat(r.text)]));
  assert.deepEqual(text, {
    burnOnly: 'LP tokens burned, signed by the creator: 3% of the LP. No SOL left the pool.',
    burnBuy: 'LP tokens burned, signed by the creator: 3% of the LP. No SOL left the pool.',
    burnSell: 'LP tokens burned, signed by the creator: 3% of the LP. 2.50 SOL left the pool in the same transaction.',
  });
});

test('timeline: an entry stored without `withdraw` is a burn when no SOL left the vault, as the server reads it (built)', () => {
  const old = { kind: 'remove', byCreator: true, lpShare: 0.03, lpDelta: -3 };
  const rec = {
    pool: { status: 'trading', walletMade: true, flaggedAt: T0 + 60_000 },
    liq: [
      { ...old, sig: 'oldBurn', at: T0, solBefore: null, solAfter: null, solOut: null },
      { ...old, sig: 'oldZero', at: T0 + 1000, solBefore: 100, solAfter: 100, solOut: 0 },
      { ...old, sig: 'oldWithdraw', at: T0 + 2000, solBefore: 100, solAfter: 97, solOut: 3 },
    ],
  };
  const text = Object.fromEntries(timelineRows(rec).filter((r) => r.key.startsWith('tx:')).map((r) => [r.key.slice(3), flat(r.text)]));
  assert.deepEqual(text, {
    oldBurn: 'LP tokens burned, signed by the creator: 3% of the LP. No SOL left the pool.',
    oldZero: 'LP tokens burned, signed by the creator: 3% of the LP. No SOL left the pool.',
    oldWithdraw: 'Liquidity removed, signed by the creator: 3% of the LP, 3.00 SOL out.',
  });
});

test('board: the trading tile does not say none have burned LP next to a pool whose LP history is not read yet (built)', () => {
  const note = (trading) => flat(tileTexts({ record: {}, trading })[2].note);
  const row = (over) => ({ walletMade: true, lpBurned: false, notCountedReason: null, ...over });
  assert.equal(note([row()]), 'None have burned LP.');
  assert.equal(note([row(), row({ notCountedReason: 'lpUnread' })]), '1 has its LP history not read yet.');
  assert.equal(note([row({ lpBurned: true, notCountedReason: 'lpBurned' }), row({ notCountedReason: 'lpUnread' }), row({ notCountedReason: 'lpUnread' })]),
    '1 has burned LP. 2 have their LP history not read yet.');
});

test('the pages and the server carry the same attribution, in the guide\'s words, with the trailing slash (built)', async () => {
  const pages = await import('../public/ui.js');
  const server = await import('../src/util.js');
  assert.deepEqual({ ...pages.ATTRIBUTION }, { ...server.ATTRIBUTION });
  assert.deepEqual({ ...server.ATTRIBUTION }, { text: 'Powered by Coingecko API', url: 'https://www.coingecko.com/en/api/' });
  assert.equal(server.attributionLine(), 'Powered by Coingecko API (https://www.coingecko.com/en/api/)');
});

// The copy rule: no verdict words in what the pages or the check show. 'withdraw + sell' is the shape key
// the record stores (src/chain.js); the pages show it as 'Withdraw + swap'.
test('copy: the strings the pages and the check show use no verdict words, and no "v1" (built)', async () => {
  const fs = await import('node:fs');
  const BARRED = /\b(safe|safer|safety|buy|buys|buying|sell|sells|selling|avoid|avoids|avoided|scams?|rugs?|rugged|profits?|profitable)\b/i;
  const KEYS = new Set(["'withdraw + sell'"]);
  const files = ['public/app.js', 'public/check.js', 'public/record.js', 'public/ui.js', 'public/index.html', 'src/check.js', 'src/flags.js', 'src/routes.js'];
  for (const f of files) {
    const code = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    const strings = code.match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) || [];
    for (const s of strings) {
      if (KEYS.has(s)) continue;
      assert.doesNotMatch(s, BARRED, `${f}: ${s.slice(0, 80)}`);
      assert.doesNotMatch(s, /\bby v1\b/i, `${f}: ${s.slice(0, 80)}`);
    }
  }
});
