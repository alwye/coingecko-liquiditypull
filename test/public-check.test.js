// The check page's timeline wording (public/check.js), run in Node. The page imports '/ui.js' as the browser
// serves it; a resolve hook points that at public/ui.js. Neither module touches the DOM when loaded, and the
// rows tested here are text only.
import test from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';

const UI = new URL('../public/ui.js', import.meta.url).href;
if (module.registerHooks) module.registerHooks({ resolve: (spec, ctx, next) => next(spec === '/ui.js' ? UI : spec, ctx) });
else module.register(`data:text/javascript,${encodeURIComponent(`export const resolve = (s, c, n) => n(s === '/ui.js' ? ${JSON.stringify(UI)} : s, c);`)}`);
const { timelineRows, replayParts } = await import('../public/check.js');
const { tileTexts, recordText, isReplay, tradingSubText, TRADING_WORDS } = await import('../public/app.js');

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

// The copy rule: no verdict words in what the pages or the check show. 'withdraw + sell' and 'sold out' are
// shape keys the record stores (src/chain.js, src/routes.js); the pages show them as 'Withdraw + swap' and
// 'Emptied by trades'.
test('copy: the strings the pages and the check show use no verdict words, and no "v1" (built)', async () => {
  const fs = await import('node:fs');
  const BARRED = /\b(safe|safer|safety|buy|buys|buying|sell|sells|selling|avoid|avoids|avoided|scams?|rugs?|rugged|profits?|profitable)\b/i;
  const KEYS = new Set(["'withdraw + sell'", "'sold out'"]);
  const files = ['public/app.js', 'public/check.js', 'public/record.js', 'public/ui.js', 'public/index.html', 'src/check.js', 'src/flags.js', 'src/routes.js'];
  for (const f of files) {
    const code = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    const strings = code.match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) || [];
    for (const s of strings) {
      if (KEYS.has(s)) continue;
      assert.doesNotMatch(s, BARRED, `${f}: ${s.slice(0, 80)}`);
      assert.doesNotMatch(s, /\bsold out\b/i, `${f}: ${s.slice(0, 80)}`);
      assert.doesNotMatch(s, /\bby v1\b/i, `${f}: ${s.slice(0, 80)}`);
    }
  }
});

// The replay of 12 Dec: 1,905 counted of 1,947 flagged while trading (late-scan and LP-burned flags are listed,
// not counted), and 201 counted pools read on Solana from creation.
test('board: the record line says the pools are the counted ones, and the adds tile says which pools were read from creation (built)', () => {
  const rec = { from: Date.parse('2026-12-06T04:52:31Z'), counted: { n: 1905, pulled: 1897 }, km: { n: 1905, medianMin: 39.158 } };
  assert.equal(recordText(rec), 'Since 6 Dec 2026 04:52 UTC: 1,905 counted pools flagged while trading, 1,897 pulled. Half were pulled within 39 minutes of the flag (Kaplan-Meier, n=1,905).');
  const adds = tileTexts({ record: { outsideAdds: { poolsRead: 201, adds: 0 } }, trading: [] })[3];
  assert.equal(flat(adds.label), 'liquidity adds by other wallets');
  assert.equal(flat(adds.note), 'in 201 pools whose liquidity history was read on Solana from creation, as for pools flagged before the 10 s watch started. The watch reads the others from their flag on.');
});

// app.js stops reading /api/board after a replay body (ui.poll until), and only then.
test('board: the status line stops reading the board after a replay body, not after a live one (built)', () => {
  assert.equal(isReplay({ mode: 'replay', now: 1 }), true);
  assert.equal(isReplay({ mode: 'live', now: 1 }), false);
  assert.equal(isReplay(null), false);
});

// The replay's refusal (src/check.js replayLine) as the check page shows it: the offered pool and the README's
// 'Run it' section are links; the text reads the same.
test('check: the replay refusal links the offered pool and the README\'s Run it section (built)', () => {
  const ADAM = 'gccDVggCUZCDF2fVaU7YbVgUz6z2KWAX4nExj7hS8aS';
  const RUN_IT = { text: 'Run it in the README', href: 'https://github.com/alwye/coingecko-tollbooth#run-it', title: null, out: true };
  const sentence = 'Not in this replay. It checks only the 2,034 pools in the recording, their tokens and their makers. Try a pulled one: Adamtoshi. A live check of any address needs your own Coingecko API key: see Run it in the README.';
  assert.deepEqual(replayParts({ sentence, example: { address: ADAM, symbol: 'Adamtoshi' } }), [
    'Not in this replay. It checks only the 2,034 pools in the recording, their tokens and their makers. Try a pulled one: ',
    { text: 'Adamtoshi', href: `/check/${ADAM}`, title: `Check pool ${ADAM}`, out: false },
    '. A live check of any address needs your own Coingecko API key: see ',
    RUN_IT,
    '.',
  ]);
  // No sentence from the server: the page's own line, with the same link.
  assert.deepEqual(replayParts({}).slice(1), [RUN_IT, '.']);
  // A token named like the phrase is not taken for it.
  const odd = sentence.replace('Adamtoshi', RUN_IT.text);
  const parts = replayParts({ sentence: odd, example: { address: ADAM, symbol: RUN_IT.text } });
  assert.deepEqual(parts.filter((x) => typeof x !== 'string').map((x) => x.href), [`/check/${ADAM}`, RUN_IT.href]);
  assert.equal(parts.map((x) => (typeof x === 'string' ? x : x.text)).join(''), odd);
});

// In replay the clock stopped at the end of the recording: the board says the pools were trading then, as the
// check page's 'Trading when the recording ended'. Live words stay as they were.
test('board: in replay the trading section and tile say "when the recording ended"; live says "now" (built)', () => {
  const rows = [{ pool: 'a', solNow: 222.5 }, { pool: 'b', solNow: 779 }];
  const tile = (mode, trading) => tileTexts({ mode, record: {}, trading })[2].label;
  assert.equal(tile('replay', rows), 'flagged pools trading when the recording ended');
  assert.equal(tile('replay', rows.slice(0, 1)), 'flagged pool trading when the recording ended');
  assert.equal(tile('live', rows), 'flagged pools trading now');
  assert.equal(tileTexts({ record: {}, trading: rows })[2].label, 'flagged pools trading now');
  assert.deepEqual({ ...TRADING_WORDS.replay }, {
    title: 'Trading when the recording ended', label: 'Flagged pools trading when the recording ended',
    empty: 'No flagged pool was trading when the recording ended.', tile: 'trading when the recording ended', ago: ' before the end',
  });
  assert.deepEqual({ ...TRADING_WORDS.live }, { title: 'Trading now', label: 'Flagged pools trading now', empty: 'No flagged pool is trading now.', tile: 'trading now', ago: ' ago' });
  assert.equal(tradingSubText('replay', rows, 10), 'Flagged pools that still held their SOL when the recording ended. Read on Solana every 10 seconds.');
  assert.equal(tradingSubText('replay', [{ pool: 'a', solNow: null }], 10), 'Flagged pools still trading when the recording ended. This recording has no Solana reads of them.');
  assert.equal(tradingSubText('live', rows, 10), 'Flagged pools that still hold their SOL. Read on Solana every 10 seconds.');
  assert.equal(tradingSubText('live', [], 10), 'Flagged pools that still hold their SOL. Read on Solana every 10 seconds.');
});
