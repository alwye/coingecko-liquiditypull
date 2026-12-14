// The check page's timeline wording (public/check.js), run in Node. The page imports '/ui.js' as the browser
// serves it; a resolve hook points that at public/ui.js. Neither module touches the DOM when loaded, and the
// rows tested here are text only.
import test from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';

const PUB = new URL('../public/', import.meta.url).href;
// The pages import each other as '/ui.js', '/icons.js', '/story.js': served from public/.
const PAGE = /^\/[a-z]+\.js$/;
if (module.registerHooks) module.registerHooks({ resolve: (spec, ctx, next) => next(PAGE.test(spec) ? PUB + spec.slice(1) : spec, ctx) });
else module.register(`data:text/javascript,${encodeURIComponent(`export const resolve = (s, c, n) => n(/^\\/[a-z]+\\.js$/.test(s) ? ${JSON.stringify(PUB)} + s.slice(1) : s, c);`)}`);
const { timelineRows, replayParts, when, checkedText, walletSplit } = await import('../public/check.js');
const { isReplay } = await import('../public/app.js');
const { storyText, TRADE_TEST, spottedAgo, afterSpotting, signerWords, hookTick } = await import('../public/story.js');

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
    burnOnly: 'LP tokens burned, signed by the creator: 3% of them. No SOL left the pool.',
    burnBuy: 'LP tokens burned, signed by the creator: 3% of them. No SOL left the pool.',
    burnSell: 'LP tokens burned, signed by the creator: 3% of them. 2.50 SOL left the pool in the same transaction.',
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
    oldBurn: 'LP tokens burned, signed by the creator: 3% of them. No SOL left the pool.',
    oldZero: 'LP tokens burned, signed by the creator: 3% of them. No SOL left the pool.',
    oldWithdraw: 'Liquidity removed, signed by the creator: 3% of the LP tokens, 3.00 SOL out.',
  });
});

// The pull's row says how the SOL left in the sentence's words ('In one transaction.'), not a bare 'Withdraw.'.
test('timeline: the pull row names the share in LP tokens and the shape in words (built: Adamtoshi\'s pull of 7 Dec)', () => {
  const sig = '2iHZur57ayndRJTLxtsfEBNcwFs9eev8pNrv55Wp3W5ynYJtAUtZL7CDMZ1fw42SPYSJoZbztoSoTNSTh8pAqDzx';
  const at = Date.parse('2026-12-07T03:09:50Z');
  const pull = { at, seenAt: at + 7302, sig, byCreator: true, solOut: 1278.43, shape: 'withdraw', followUps: [] };
  const rec = {
    pool: { status: 'pulled', walletMade: true, flaggedAt: at - 25 * 60_000, pull },
    liq: [{ kind: 'remove', sig, at, byCreator: true, lpShare: 1, lpDelta: -100, withdraw: true, solBefore: 1278.43, solAfter: 0, solOut: 1278.43 }],
  };
  const row = timelineRows(rec).find((r) => r.key === `tx:${sig}`);
  assert.equal(flat(row.text), 'Pull, signed by the creator: 100% of the LP tokens, 1,278 SOL out. In one transaction. Seen 7 s after the block.');
  assert.doesNotMatch(flat(row.text), /\bLP\b(?! tokens)/);
});

// Replay: the clock stopped at the end of the recording, so a time on its last day still gets its day, and
// the result's caption says it comes from the recording, not when it was 'checked'.
test('check: replay times always carry the day and the caption says the recording; live keeps today short (built)', async () => {
  const ui = await import('../public/ui.js');
  const end = Date.parse('2026-12-12T14:36:40.947Z');
  const t = Date.parse('2026-12-12T14:03:10Z');
  ui.clock.set(end, 'replay');
  assert.equal(when(t, {}, 'replay'), '12 Dec 14:03 UTC');
  assert.equal(when(t, { seconds: true, utc: false }, 'replay'), '12 Dec 14:03:10');
  assert.equal(checkedText({ mode: 'replay', checkedAt: end }), 'Read from the recording');
  ui.clock.set(end, 'live');
  ui.clock.frozen = end; // the reader's today is the record's last day
  assert.equal(when(t, {}, 'live'), '14:03 UTC');
  assert.equal(when(Date.parse('2026-12-07T02:33:00Z'), {}, 'live'), '7 Dec 02:33 UTC');
  assert.equal(checkedText({ mode: 'live', checkedAt: end }), 'Checked 14:36:40 UTC');
  ui.clock.frozen = null;
});

test('check: a wallet shows its first 8 pools, the rest behind "All N pools" (built)', () => {
  const pools = Array.from({ length: 32 }, (_, i) => ({ pool: `P${i}`, symbol: 'Democat' }));
  const s = walletSplit(pools);
  assert.deepEqual([s.shown.length, s.more.length, s.summary], [8, 24, 'All 32 pools']);
  assert.deepEqual([s.shown[0].pool, s.more[0].pool, s.more.at(-1).pool], ['P0', 'P8', 'P31']);
  const few = walletSplit(pools.slice(0, 8));
  assert.deepEqual([few.shown.length, few.more.length, few.summary], [8, 0, null]);
  assert.deepEqual(walletSplit([null, { pool: 'P1' }, { symbol: 'no pool' }]).shown.map((r) => r.pool), ['P1']);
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
  const files = ['public/app.js', 'public/story.js', 'public/icons.js', 'public/check.js', 'public/record.js', 'public/ui.js', 'public/index.html', 'src/check.js', 'src/flags.js', 'src/routes.js'];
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
  const RUN_IT = { text: 'Run it in the README', href: 'https://github.com/alwye/coingecko-liquiditypull#run-it', title: null, out: true };
  const sentence = 'Not in this replay. It checks only the 2,034 pools in the recording, their tokens and their creators. Try a pulled one: Adamtoshi. A live check of any address needs your own Coingecko API key: see Run it in the README.';
  assert.deepEqual(replayParts({ sentence, example: { address: ADAM, symbol: 'Adamtoshi' } }), [
    'Not in this replay. It checks only the 2,034 pools in the recording, their tokens and their creators. Try a pulled one: ',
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

// The board's story on the 12 Dec replay: the record's summary as /api/board gives it.
async function replayBody() {
  const fs = await import('node:fs');
  const { loadSnapshot, ReplayStore } = await import('../src/replay.js');
  const { summary } = await import('../src/record.js');
  const dir = new URL('../replay/', import.meta.url);
  const file = fs.readdirSync(dir).find((f) => /^record-.*\.json\.gz$/.test(f));
  const snap = loadSnapshot(new URL(file, dir).pathname);
  const record = summary(new ReplayStore(snap).all(), snap.meta.to);
  return { mode: 'replay', record, trading: [{ pool: 'P1' }], pulled: { rows: [{ kind: 'pull', pool: 'P2' }] } };
}

// Every word the story shows, hook to the trading test (the end section is outside the budget).
function storyWords(t) {
  return [
    t.hook.h1, t.hook.line, t.hook.pulledLabel, t.hook.litLabel, t.hook.playLabel,
    t.how.h2, t.how.line, ...t.how.frames, t.how.proof,
    t.spotted.h2, t.spotted.line, t.spotted.title, t.spotted.buyersLabel, t.spotted.sellersLabel, t.spotted.usdLabel, t.spotted.turnLabel, t.spotted.ageLabel,
    t.clock.h2,
    t.again.h2, t.again.top, t.again.ring, t.again.single,
    t.trade.h2, t.trade.line, t.trade.answer, t.trade.scale, t.trade.fine, ...TRADE_TEST.rows.map((r) => r.label),
  ].filter(Boolean);
}

test('story: on the 12 Dec replay every sentence names its subject and its figure (built)', async () => {
  const t = storyText(await replayBody());
  assert.equal(t.hook.h1, 'We watched 1,905 busy new Solana pools. Their creators pulled 1,897.');
  assert.equal(t.hook.line, 'Each dot is one pool, where a new token trades for SOL. It goes dark when its creator takes the SOL out.');
  assert.equal(t.hook.lit, 8);
  assert.equal(t.hook.litLabel, 'still trading when the recording ended');
  assert.equal(t.hook.aria, '1,905 dots, one per pool. 1,897 go dark: pulled by their creator. 8 stay lit: still trading when the recording ended.');
  assert.equal(t.hook.playLabel, 'not pulled yet');
  assert.equal(t.hook.other, 0);
  assert.equal(t.how.proof, "1,897 of 1,897 pulls were signed by the pool's creator.");
  // 6.8 times its size had traded through the middle pool by the time it was spotted, 16 minutes old: not
  // the rule's 162 a day, which scales a pool under an hour old to 24 hours.
  assert.deepEqual([t.spotted.buyers, t.spotted.sellers, t.spotted.usd, t.spotted.turn, t.spotted.age], [865, 25, 75000, 6.8, 16]);
  assert.equal(t.spotted.turnLabel, 'its size, traded so far');
  assert.doesNotMatch(t.spotted.turnLabel, /\bday\b/);
  assert.equal(t.spotted.title, 'Middle values for the 1,905 pools, when spotted');
  assert.equal(t.clock.h2, 'Half the 1,905 pools were pulled within 40 minutes of being spotted.');
  assert.equal(t.clock.aria, 'Share of the 1,905 pools pulled, by time after being spotted: half by 40 min, 71% by 1 h, 90% by 2 h, 94% by 3 h.');
  assert.equal(t.again.h2, '130 wallets made more than one of these pools.');
  assert.deepEqual([t.again.top, t.again.ring, t.again.single, t.again.topPools, t.again.pools], ['31 pools from one wallet', '793 pools from those 130', '1,112 pools, one per wallet', 31, 793]);
  assert.equal(t.again.topLabel, 'Check the wallet that made 31 of these pools');
  assert.equal(t.use.checkLine, 'The check shows who made a pool, and what its creator did with other pools.');
  assert.deepEqual(t.use.tries.map((x) => [x.kind, x.address]), [['pulled', 'P2'], ['wallet', t.again.topWallet], ['lit', 'P1']]);
  assert.equal(t.use.nowTitle, 'Still trading when the recording ended');
  assert.equal(t.use.latestTitle, 'Last pulls before the recording ended');
});

test('story: under 220 words, no jargon, no dots between parts, no em dashes (built)', async () => {
  const t = storyText(await replayBody());
  const words = storyWords(t);
  const count = words.join(' ').split(/\s+/).filter(Boolean).length;
  assert.ok(count < 220, `${count} words`);
  const all = [...words, ...Object.values(t.use).filter((x) => typeof x === 'string'), ...t.use.tries.map((x) => x.label)];
  for (const w of all) {
    assert.doesNotMatch(w, /\b(flag\w*|counted|kaplan|meier|LP|at risk|censored|median|liquidity)\b/i, w);
    assert.doesNotMatch(w, /[·—]/, w);
  }
});

test('story: live words, and the fallbacks when the record cannot back a sentence (built)', async () => {
  const b = await replayBody();
  const live = storyText({ ...b, mode: 'live' });
  assert.equal(live.hook.litLabel, 'still trading');
  assert.equal(live.use.nowTitle, 'Still trading now');
  assert.equal(live.use.latestTitle, 'Latest pulls');
  assert.equal(live.use.botsLine, 'tokens of spotted pools still trading, one per line.');
  assert.match(live.use.checkLine, /^The check reads on Solana who can pull the pool/);
  // Live, counted pools emptied by trades or no longer followed are neither dark nor lit: grey.
  const mixed = storyText({ mode: 'live', record: { counted: { n: 40, pulled: 30, trading: 5, quiet: 1, emptied: 3, stopped: 1 } } });
  assert.deepEqual([mixed.hook.lit, mixed.hook.other], [6, 4]);
  assert.equal(mixed.hook.aria, '40 dots, one per pool. 30 go dark: pulled. 6 stay lit: still trading. 4 stay grey: emptied by trades or no longer followed.');
  // A pull whose signer is not read yet: the hook does not credit the creators.
  const partial = storyText({ ...b, mode: 'live', record: { ...b.record, signers: { pulls: 1897, read: 1890, byCreator: 1890 } } });
  assert.equal(partial.hook.h1, 'We watched 1,905 busy new Solana pools. 1,897 were pulled.');
  assert.equal(partial.how.proof, "1,890 of the 1,890 pulls read so far were signed by the pool's creator.");
  const few = storyText({ mode: 'live', record: { counted: { n: 3, pulled: 1 } } });
  assert.equal(few.hook.h1, 'We are watching busy new Solana pools. Too few spotted yet.');
  assert.deepEqual([few.hook.line, few.clock.h2, few.clock.aria], [null, 'Too few pools spotted yet to time the pulls.', 'Too few pools to draw yet.']);
  assert.equal(storyText({ mode: 'live', record: { counted: { n: 40, pulled: 10 }, km: { medianMin: null } } }).clock.h2, 'Fewer than half the 40 pools have been pulled so far.');
  assert.equal(storyText({ mode: 'live', record: { counted: { n: 40, pulled: 30 }, km: { medianMin: 0.3 } } }).clock.h2, 'Half the 40 pools were pulled within a minute of being spotted.');
  assert.equal(storyText({ mode: 'live', record: { counted: { n: 40, pulled: 30 }, km: { medianMin: 1.2 } } }).clock.h2, 'Half the 40 pools were pulled within 2 minutes of being spotted.');
  const bare = storyText({ mode: 'live', record: { counted: { n: 40, pulled: 30 } } });
  assert.deepEqual([bare.spotted.buyers, bare.spotted.usd, bare.again.top, bare.how.proof], [null, null, null, null]);
  assert.equal(bare.again.h2, 'No wallet has made more than one of these pools yet.');
});

test('story: the trading test shows the study\'s figures (built)', async () => {
  const fs = await import('node:fs');
  const study = JSON.parse(fs.readFileSync(new URL('../studies/trading-2026-12-14.json', import.meta.url), 'utf8'));
  const one = (x) => `${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(1)}%`;
  const t = Object.fromEntries(study.tests.map((x) => [x.id, x]));
  assert.deepEqual(TRADE_TEST.rows.map((r) => r.fig), [one(t.test1.meanPct), one(t.test2.meanPct), one(t.both.meanPct)]);
  assert.deepEqual(TRADE_TEST.rows.map((r) => r.pct), [t.test1.meanPct, t.test2.meanPct, t.both.meanPct].map((x) => Math.round(x * 100) / 100));
  assert.equal(TRADE_TEST.rows[0].label, `first ${t.test1.pools} pools`);
  assert.equal(TRADE_TEST.rows[1].label, `next ${t.test2.pools} pools`);
  assert.equal(t.both.pools, t.test1.pools + t.test2.pools);
  assert.equal(TRADE_TEST.rows[2].label, `all ${t.both.pools.toLocaleString('en')}`);
  // The trades ran on new pools made on 13 Dec, after the recording: the line says when, and that they were paper trades.
  assert.match(storyText({}).trade.line, /^On 13 Dec we paper-traded new pools/);
  assert.match(TRADE_TEST.rows[0].title, new RegExp(`${t.test1.trades} paper trades`));
  assert.match(TRADE_TEST.rows[1].title, new RegExp(`${t.test2.trades} paper trades`));
  assert.match(storyText({}).trade.fine, new RegExp(`^${t.both.trades} paper trades of 1 SOL`));
  assert.match(TRADE_TEST.rows[2].title, new RegExp(`${Math.abs(Math.round(t.both.solPerDay * 100) / 100)} SOL a day`));
});

test('story: cards and rows say when, in the mode\'s words (built)', () => {
  const end = Date.parse('2026-12-12T14:36:40.947Z');
  assert.equal(flat(spottedAgo(Date.parse('2026-12-12T14:28:39Z'), true, end)), 'spotted 8 min before the end');
  assert.equal(flat(spottedAgo(Date.parse('2026-12-12T14:28:39Z'), false, end)), 'spotted 8 min ago');
  assert.equal(spottedAgo(null, true, end), null);
  assert.equal(flat(afterSpotting(7.2)), '7 min after spotting');
  assert.equal(flat(afterSpotting(-2)), 'before it was spotted');
  assert.deepEqual([{ byCreator: true }, { byCreator: false }, { byCreator: null }, { kind: 'emptied' }].map(signerWords), ['creator', 'another wallet', 'not read', 'emptied by trades']);
});

test('story: the caption under the hook\'s counters while the time-lapse runs (built)', () => {
  assert.equal(hookTick(0, true), 'when spotted');
  assert.equal(flat(hookTick(39.4, true)), '39 min after being spotted');
  assert.equal(flat(hookTick(150, false)), '2.5 h after being spotted');
  assert.equal(hookTick(-1, true), 'by the end of the recording');
  assert.equal(hookTick(-1, false), 'by now');
  assert.equal(hookTick(null, true), '');
});

// The story's own literals (aria labels, titles, legends set in the section builders) keep the board's
// words, and every icon a page names exists: icon() throws on an unknown name, which would blank a page.
test('story: no jargon in any string in story.js, and every icon named in the pages exists (built)', async () => {
  const fs = await import('node:fs');
  const { ICON_NAMES } = await import('../public/icons.js');
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const code = read('public/story.js').replaceAll('/api/flags.txt', '').replaceAll('/api/flags', '');
  for (const s of code.match(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) || []) {
    assert.doesNotMatch(s, /\b(flag\w*|counted|kaplan|meier|LP|at risk|censored|median|liquidity)\b/i, s.slice(0, 80));
  }
  for (const f of ['public/story.js', 'public/ui.js', 'public/check.js', 'public/record.js', 'public/app.js']) {
    for (const m of read(f).matchAll(/\bicon\('([\w-]+)'/g)) assert.ok(ICON_NAMES.includes(m[1]), `${f}: icon '${m[1]}'`);
  }
});

// The record page's own words: no jargon, no dots between parts, 'Kaplan-Meier' once (in the closed method
// panel, where it is said what it is), and no panel built open. Data paths ('flags.rule') and CSS classes
// ('c-flagged') are one word with no space, and stay; so do the /api/flags links.
test('record: no jargon in the strings of record.js, figures in sans, and every panel starts closed (built)', async () => {
  const fs = await import('node:fs');
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  const js = read('public/record.js');
  const code = js.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n').replaceAll('/api/flags', '');
  const strings = (code.match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) || []).filter((s) => !/^['"`][\w.\-+*[\]=${}]*['"`]$/.test(s));
  for (const s of strings) {
    assert.doesNotMatch(s, /\b(flags?|flagged|censored|median|makers?|withdrawn)\b|\bn=|\bat risk\b|on-time scan|\bLP\b(?! tokens?\))/i, s.slice(0, 80));
    assert.doesNotMatch(s, /[·—]/, s.slice(0, 80));
  }
  assert.equal(strings.filter((s) => /Kaplan-Meier/.test(s)).length, 1);
  assert.doesNotMatch(js, /\bopen\s*[:=]\s*true\b/);
  // Figures in sans with tabular numbers: no mono class in the page, no mono font in its sheet.
  assert.doesNotMatch(code, /'mono\b|\bmono'/);
  assert.doesNotMatch(read('public/record.css'), /var\(--mono\)/);
  // 'Powered by Coingecko API' once per section with API data (the first screen, All pulls, Left out of the
  // figures, Method and data); the 6 Dec study inside Method and data has a plain source line, not a second one.
  assert.equal((code.match(/\bui\.caption\(/g) || []).length, 4);
  assert.match(code, /ui\.sourceCaption\('Recorded study: /);
});
