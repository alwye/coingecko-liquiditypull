import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NewPoolLogger, readNewPool, readLpSupply, dueMark } from '../src/newpools.js';

const MIN = 60_000;
const fixture = (f) => JSON.parse(fs.readFileSync(new URL(`./fixtures/newpools/${f}`, import.meta.url), 'utf8'));
const PAGES = { 1: fixture('megafilter-page1.json'), 2: fixture('megafilter-page2.json') };
const POOLS = fixture('gma-pools.json');
const LP = fixture('gma-lp.json');
const SENT = PAGES[1]._sentAt; // 2026-12-06T14:25:48.827Z
const OLDEST_1 = Date.parse('2026-12-06T14:12:34Z'); // oldest pool on page 1
const OLDEST_2 = Date.parse('2026-12-06T14:06:33Z'); // oldest pool on page 2
const at = (iso) => Date.parse(`2026-12-06T${iso}Z`);
const QUERY = { networks: 'solana', dexes: 'pumpswap', sort: 'pool_created_at_desc', include: 'base_token,quote_token' };
const quiet = { info() {}, warn() {}, error() {} };

const POOPALOT = '9sWHveCtpKP31pDMN5h5rHqyFQGctJYqY5iwYJ3wmcZj';
const BNUT = 'DjRmnhdo99bPqfUzzAtEMTFfK7txWJJPmMxBAk6Wnk8i';
const FEDVIL = '9GS55V3zyLRKjVbWePYaZ488PbeksyJQ4zgqr5nfzQUg';
const ANIME = '9iW1ZxmbNACru9JCDAQYQSxTA2sxt19UafdmSG8SFtne'; // ANIME / POU: no SOL side
// Withdrawn between the first read (14:26:19) and the re-read (14:36:47).
const CHOMPA = 'FBqMrxYufRsF8JX1CGu5fFourp97k7Zqve7tkEhEzzeE';
const AVENGERS = 'FUtGixAfNLFJnozdXbgLNNmzZXFVxBRnUuRo3qq1TRjn';
// Page 1 pools made by 14:15:00, the first to reach 15 min.
const FIRST_SEVEN = ['BMN4g37BcXWMHcUrUnrTangw58byiw47XbxszCiUkqUA', '3vUzLCto6cTC7pAYTCaR3Q4fHySMwKCvtbVoLhDn7bYy', '6CgAox2oZs724v5Q47bAnFX7Dr5NSh9WUPHYCRpusU4P', '4mCPhHRr2d2ZpjEVd17k4SXJFMJ8GPfJ7MLNvjrAMLvt', '5tPksDJ5uVB24qM1SaYVnmE6pTtp85QpkwauLcBtm2ky', '7uaeyVxA34HSR9ELExGBDUGuVahDnBHwVuw7CLLbYeTR', BNUT];

// A logger on a fresh folder, with megafilter and getMultipleAccounts answered from the saved replies.
// view(page, t), if given, answers megafilter instead. While net.fail is set, every RPC call throws it.
function setup(t, { fail = null, view = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newpools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = { cg: [], rpc: [] };
  const clock = { t: SENT };
  const net = { fail };
  const cg = {
    megafilter: async (params) => {
      calls.cg.push(params);
      return view ? view(params.page, clock.t) : PAGES[params.page];
    },
  };
  const saved = new Map([POOLS, LP].map((f) => [f.request.dataSlice.offset, f]));
  const rpc = async (method, params, opts) => {
    calls.rpc.push({ method, keys: params[0], opts: params[1], lane: opts?.lane });
    if (net.fail) throw net.fail;
    const f = saved.get(params[1].dataSlice.offset);
    return {
      context: f.result.context,
      value: params[0].map((k) => {
        assert.ok(f.keys.includes(k), `no saved reply for ${k}`);
        return f.result.value[f.keys.indexOf(k)];
      }),
    };
  };
  const make = () => new NewPoolLogger({ cg, rpc, dir, now: () => clock.t, log: quiet });
  const lines = () => fs.readdirSync(path.join(dir, 'newpools')).sort().flatMap((f) => fs.readFileSync(path.join(dir, 'newpools', f), 'utf8').split('\n').filter(Boolean));
  const rows = (type) => lines().map(parse).filter((r) => r?.type === type);
  return { dir, calls, clock, net, make, lines, rows };
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

test('reads the creator, mints and lp_supply from a saved getMultipleAccounts reply', () => {
  const reads = POOLS.result.value.map(readNewPool);
  const of = (pool) => reads[POOLS.keys.indexOf(pool)];
  assert.equal(reads.filter(Boolean).length, 39);
  assert.equal(reads.filter((r) => r?.walletMade).length, 32);
  assert.equal(reads.filter((r) => r?.walletMade === false).length, 7);
  assert.deepEqual(of(POOPALOT), { mint: '3S4SRUEtXVg6Cb1aamvafxZNLvKJGDwCauFFAvvpSAp5', creator: '6QJV79KqdBxntDqmsCHqvZTyENiJjP5iWzhknuabB7Kd', walletMade: true, lpSupply: 100 });
  assert.deepEqual(of(BNUT), { mint: '8AhqLbqkZwTdk4FhDtc4hME1nSxT3waXC6bdnH7tpump', creator: 'Eq9AFUviZoxXCKU8VZzS9cyrTmbmgwMewp8BmoYc5CN8', walletMade: false, lpSupply: 4193388283838 });
  // A pump.fun token in a pool a wallet made.
  assert.deepEqual(of(FEDVIL), { mint: '2baojjTB5ap8B2fMYUKi89DRUb3hM5pKYUqqHmCGpump', creator: 'EZXxATQ9ZjXD7ADassAy9mAJ8WwzA9B7hzRqhNj83WH8', walletMade: true, lpSupply: 21223 });
  assert.equal(of(ANIME), null);
  assert.equal(readNewPool(null), null);
  assert.equal(readNewPool({ ...POOLS.result.value[0], owner: '11111111111111111111111111111111' }), null);
});

test('reads lp_supply from a saved 8-byte slice; a missing account is closed', () => {
  const lp = (pool) => readLpSupply(LP.result.value[LP.keys.indexOf(pool)]);
  assert.deepEqual(lp(LP.keys.at(-1)), { lpSupply: null, closed: true });
  assert.deepEqual(lp('AUehrmuCrTBtNg7iqjjtb4FWSFeQdJeM3GjK7BVnp6WK'), { lpSupply: 264575131106459 });
  assert.deepEqual(lp(CHOMPA), { lpSupply: 100 });
  assert.deepEqual(lp('8qXTKxJyoEKrX9GzWpEwMWcKD47ENACiHZ59msGwDiLw'), { lpSupply: 33260 });
});

test('a re-read is due from its mark until twice the mark', () => {
  assert.equal(dueMark(0, [], 14.9 * MIN), null);
  assert.equal(dueMark(0, [], 15 * MIN), 15);
  assert.equal(dueMark(0, [], 29.9 * MIN), 15);
  assert.equal(dueMark(0, [], 30 * MIN), null);
  assert.equal(dueMark(0, [], 61 * MIN), 60);
  assert.equal(dueMark(0, [60], 61 * MIN), null);
  assert.equal(dueMark(0, [15, 60], 360 * MIN), 360);
  assert.equal(dueMark(0, [], 720 * MIN), null);
});

test('the first poll reads page 1 only and logs its new SOL pools', async (t) => {
  const s = setup(t);
  const logger = s.make();
  const out = await logger.poll();
  assert.deepEqual(s.calls.cg, [{ ...QUERY, page: 1 }]);
  assert.equal(s.calls.rpc.length, 1);
  assert.deepEqual(s.calls.rpc[0].opts, { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 211 } });
  assert.equal(s.calls.rpc[0].lane, 'bg');
  assert.equal(s.calls.rpc[0].keys.length, 19);
  assert.ok(!s.calls.rpc[0].keys.includes(ANIME));
  const rows = s.rows('pool');
  assert.equal(rows.length, 19);
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'newpools')), ['2026-12-06.jsonl']);
  assert.equal(rows.filter((r) => r.walletMade).length, 15);
  assert.deepEqual(rows.find((r) => r.pool === POOPALOT), {
    type: 'pool', pool: POOPALOT, mint: '3S4SRUEtXVg6Cb1aamvafxZNLvKJGDwCauFFAvvpSAp5', symbol: 'POOPALOT', createdAt: at('14:21:35'), seenAt: SENT,
    creator: '6QJV79KqdBxntDqmsCHqvZTyENiJjP5iWzhknuabB7Kd', walletMade: true, reserveUsd: 11349.0985, vol24: 1728.8477403419, buyers24: 35, sellers24: 11, lpSupply: 100,
  });
  assert.deepEqual(rows.find((r) => r.pool === BNUT), {
    type: 'pool', pool: BNUT, mint: '8AhqLbqkZwTdk4FhDtc4hME1nSxT3waXC6bdnH7tpump', symbol: 'BNUT', createdAt: at('14:14:17'), seenAt: SENT,
    creator: 'Eq9AFUviZoxXCKU8VZzS9cyrTmbmgwMewp8BmoYc5CN8', walletMade: false, reserveUsd: 11269.5831, vol24: 8329.3678308717, buyers24: 175, sellers24: 59, lpSupply: 4193388283838,
  });
  assert.deepEqual(out, { at: SENT, pages: 1, newPools: 19, logged: 19, rereads: 0, gapMin: null });
  assert.deepEqual(logger.stats(), { polls: 1, pagesRead: 1, poolsToday: 19, rereadsToday: 0, lastPollAt: SENT, lastGapMin: null });
});

test('page 2 is read when page 1 does not reach back to 3 min before the previous poll', async (t) => {
  const s = setup(t);
  const logger = s.make();
  s.clock.t = OLDEST_1 + 3 * MIN - 1000;
  await logger.poll();
  s.clock.t = SENT;
  const out = await logger.poll();
  assert.deepEqual(s.calls.cg.map((p) => p.page), [1, 1, 2]);
  assert.deepEqual(s.calls.cg[2], { ...QUERY, page: 2 });
  assert.equal(s.rows('pool').length, 39);
  assert.equal(s.rows('pool').filter((r) => r.walletMade === false).length, 7);
  // Page 2 pools already 15 min old get their first re-read in the same poll.
  assert.deepEqual(s.calls.rpc.map((c) => [c.opts.dataSlice.offset, c.keys.length]), [[0, 19], [0, 20], [203, 17]]);
  assert.deepEqual(out, { at: SENT, pages: 2, newPools: 20, logged: 20, rereads: 17, gapMin: 0 });
  assert.equal(logger.stats().pagesRead, 3);
});

test('page 2 is not read when page 1 reaches back to 3 min before the previous poll', async (t) => {
  const s = setup(t);
  const logger = s.make();
  s.clock.t = OLDEST_1 + 3 * MIN;
  await logger.poll();
  s.clock.t = SENT;
  const out = await logger.poll();
  assert.deepEqual(s.calls.cg.map((p) => p.page), [1, 1]);
  assert.equal(s.calls.rpc.length, 1);
  assert.deepEqual(out, { at: SENT, pages: 1, newPools: 0, logged: 0, rereads: 0, gapMin: 0 });
});

test('page 2 is read when the previous poll listed nothing from the 3 min before it', async (t) => {
  // At 14:15:40 the API had listed nothing made after 14:11:18, 4.4 min earlier (megafilter-page1.json, sent at
  // 14:25:48, shows the same thing: its newest pool was 4.2 min old). The two pools made at 14:12:04 and 14:12:06
  // were listed later, and at 14:21:50 they are on page 2. The saved rows stand in for what the API listed.
  const listedBy = (page, by) => ({ ...page, data: page.data.filter((p) => Date.parse(p.attributes.pool_created_at) <= by) });
  const s = setup(t, { view: (page, now) => (now < at('14:20:00') ? listedBy(PAGES[2], at('14:11:18')) : PAGES[page]) });
  const logger = s.make();
  s.clock.t = at('14:15:40');
  await logger.poll();
  s.clock.t = at('14:21:50');
  const out = await logger.poll();
  assert.deepEqual(s.calls.cg.map((p) => p.page), [1, 1, 2]);
  const logged = s.rows('pool').map((r) => r.pool);
  assert.ok(logged.includes('EkQzfGM5JKipB6oeGe6R1q3WHAbA1JcYY2cNCdmQfdSq'));
  assert.ok(logged.includes('54nXY1Mmix1CSgVAjVQZJDE7AWfhgHeurjTUSGf5suiN'));
  assert.equal(out.gapMin, 0);
});

test('a poll notes the gap when page 2 does not reach back either', async (t) => {
  const s = setup(t);
  const logger = s.make();
  s.clock.t = OLDEST_2 + MIN;
  await logger.poll();
  s.clock.t = SENT;
  const out = await logger.poll();
  assert.deepEqual(s.calls.cg.map((p) => p.page), [1, 1, 2]);
  assert.equal(out.gapMin, 2); // pools made 14:04:33 to 14:06:33 were not read
  assert.equal(logger.stats().lastGapMin, 2);
});

// D16 changed this: the first poll after a restart used to read page 1 only and note the gap.
test('after a restart the first poll also reads page 2 when page 1 does not reach back to the last seen pool, and logs no pool twice', async (t) => {
  const s = setup(t);
  s.clock.t = OLDEST_1 - 2 * MIN; // the files' newest seenAt; page 1 must reach back to 3 min before it
  await s.make().poll();
  s.clock.t = SENT;
  const again = s.make();
  assert.equal(again.stats().poolsToday, 19);
  const out = await again.poll();
  assert.deepEqual(s.calls.cg.map((p) => p.page), [1, 1, 2]);
  assert.deepEqual(s.calls.rpc.map((c) => [c.opts.dataSlice.offset, c.keys.length]), [[0, 19], [0, 20], [203, 17]]);
  assert.equal(s.rows('pool').length, 39);
  assert.equal(new Set(s.rows('pool').map((r) => r.pool)).size, 39);
  assert.deepEqual(out, { at: SENT, pages: 2, newPools: 20, logged: 20, rereads: 17, gapMin: 0 });
  assert.deepEqual(again.stats(), { polls: 1, pagesRead: 2, poolsToday: 39, rereadsToday: 17, lastPollAt: SENT, lastGapMin: 0 });
});

test('after a restart page 1 alone is read when it reaches back to 3 min before the last seen pool', async (t) => {
  const s = setup(t);
  s.clock.t = OLDEST_1 + 3 * MIN;
  await s.make().poll();
  s.clock.t = SENT;
  const out = await s.make().poll();
  assert.deepEqual(s.calls.cg.map((p) => p.page), [1, 1]);
  assert.equal(s.calls.rpc.length, 1);
  assert.deepEqual(out, { at: SENT, pages: 1, newPools: 0, logged: 0, rereads: 0, gapMin: 0 });
});

test('LP re-reads at 15 and 60 min, and a restart keeps what is still due', async (t) => {
  const s = setup(t);
  await s.make().poll();
  s.clock.t = at('14:30:00');
  const b = s.make();
  assert.equal(b.due.size, 19);
  await b.poll();
  let lp = s.rows('lp');
  assert.deepEqual(lp.map((r) => r.pool).sort(), [...FIRST_SEVEN].sort());
  assert.ok(lp.every((r) => r.ageMin === 15 && r.at === at('14:30:00')));
  assert.deepEqual(s.calls.rpc.at(-1).opts, { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 203, length: 8 } });
  assert.equal(lp.find((r) => r.pool === FIRST_SEVEN[0]).lpSupply, 100);
  assert.equal(lp.find((r) => r.pool === BNUT).lpSupply, 4193388283838);

  s.clock.t = at('14:37:00');
  const c = s.make();
  assert.equal(c.stats().rereadsToday, 7);
  await c.poll();
  lp = s.rows('lp');
  assert.equal(lp.length, 19);
  assert.equal(new Set(lp.map((r) => r.pool)).size, 19);
  // Withdrawn between the first read and the 15-min read.
  const pools = s.rows('pool');
  assert.equal(pools.find((r) => r.pool === CHOMPA).lpSupply, 12961481396815);
  assert.equal(pools.find((r) => r.pool === AVENGERS).lpSupply, 14142135623730);
  assert.deepEqual(lp.filter((r) => r.pool === CHOMPA || r.pool === AVENGERS).map((r) => [r.ageMin, r.lpSupply]), [[15, 100], [15, 100]]);

  s.clock.t = at('15:15:00');
  const d = s.make();
  await d.poll();
  const later = s.rows('lp').slice(19);
  assert.deepEqual(later.map((r) => r.pool).sort(), [...FIRST_SEVEN].sort());
  assert.ok(later.every((r) => r.ageMin === 60));
  assert.equal(d.stats().rereadsToday, 26);
});

test('lpSeen: the highest lp_supply logged for a pool, when first seen or re-read, also after a restart', async (t) => {
  const s = setup(t);
  const a = s.make();
  await a.poll();
  // First seen with its LP in supply, withdrawn before the 15-min read.
  assert.equal(a.lpSeen(CHOMPA), 12961481396815);
  assert.equal(a.lpSeen('So11111111111111111111111111111111111111112'), null);
  s.clock.t = at('14:37:00');
  const b = s.make();
  await b.poll();
  assert.deepEqual(s.rows('lp').filter((r) => r.pool === CHOMPA).map((r) => r.lpSupply), [100]);
  assert.equal(b.lpSeen(CHOMPA), 12961481396815); // the highest read, not the latest
  assert.equal(s.make().lpSeen(AVENGERS), 14142135623730);
});

test('pools logged before UTC midnight get their 6-h read after it, once, across restarts', async (t) => {
  const s = setup(t);
  s.clock.t = Date.parse('2026-12-06T20:00:00Z');
  await s.make().poll();
  s.clock.t = Date.parse('2026-12-07T00:05:00Z');
  const out = await s.make().poll();
  assert.deepEqual([out.logged, out.rereads], [0, 19]);
  assert.ok(s.rows('lp').every((r) => r.ageMin === 360));
  s.clock.t = Date.parse('2026-12-07T00:10:00Z');
  const c = s.make();
  assert.deepEqual(c.stats(), { polls: 0, pagesRead: 0, poolsToday: 0, rereadsToday: 19, lastPollAt: null, lastGapMin: null });
  const again = await c.poll();
  assert.deepEqual([again.logged, again.rereads], [0, 0]);
  assert.deepEqual(fs.readdirSync(path.join(s.dir, 'newpools')).sort(), ['2026-12-06.jsonl', '2026-12-07.jsonl']);
  assert.equal(s.rows('pool').length, 19);
});

test('pools wait for a chain read, then are logged without chain fields and still get LP re-reads', async (t) => {
  const fail = Object.assign(new Error('rpc getMultipleAccounts 429'), { status: 429 });
  const s = setup(t, { fail });
  const logger = s.make();
  for (const k of [0, 1, 2]) {
    s.clock.t = SENT + k * 5 * MIN;
    await assert.rejects(logger.poll(), /429/);
    assert.equal(s.rows('pool').length, k < 2 ? 0 : 19);
  }
  assert.equal(s.calls.rpc.filter((c) => c.opts.dataSlice.offset === 0).length, 3);
  assert.equal(logger.stats().lastPollAt, SENT + 10 * MIN);
  const row = s.rows('pool').find((r) => r.pool === POOPALOT);
  assert.equal(row.mint, '3S4SRUEtXVg6Cb1aamvafxZNLvKJGDwCauFFAvvpSAp5');
  assert.equal(row.seenAt, SENT);
  assert.deepEqual([row.creator, row.walletMade, row.lpSupply], [null, null, null]);
  // The RPC answers again: each logged pool gets its 15-min read.
  s.net.fail = null;
  s.clock.t = at('14:40:00');
  await logger.poll();
  const lp = s.rows('lp');
  assert.equal(lp.length, 19);
  assert.ok(lp.every((r) => r.ageMin === 15));
  assert.equal(lp.find((r) => r.pool === CHOMPA).lpSupply, 100);
});

test('a megafilter error keeps the LP re-reads, and the next poll reaches back to the last poll that read a page', async (t) => {
  // At 14:15:00 the API lists the 20 newest saved pools made by 14:14:45.
  const early = { data: [...PAGES[1].data, ...PAGES[2].data].filter((p) => Date.parse(p.attributes.pool_created_at) <= at('14:14:45')).slice(0, 20), included: [...PAGES[1].included, ...PAGES[2].included] };
  const down = Object.assign(new Error('Coingecko API returned 503'), { status: 503 });
  const s = setup(t, {
    view: (page, now) => {
      if (now === at('14:24:00')) throw down;
      return now < at('14:20:00') ? early : PAGES[page];
    },
  });
  const logger = s.make();
  s.clock.t = at('14:15:00');
  await logger.poll();
  s.clock.t = at('14:24:00');
  await assert.rejects(logger.poll(), /503/);
  // The pools made by 14:09:00 reached 15 min and were read again.
  const fifteen = ['FyzPYo38hSezvApvNmEfvygRU5runMb7BtCswnBxV2ue', '7Z3qVK8TGRTmmhHjbrYMoeNWKpS8reNGAnG5WK1UEkAD', 'FR96F9bWVvxLwZQDAqHTm5ye3QDPjPVBV34R3uq3iujH'];
  assert.deepEqual(s.rows('lp').map((r) => r.pool).sort(), fifteen.sort());
  assert.equal(logger.stats().lastPollAt, at('14:15:00'));
  // Page 1 reaches back to 14:12:34: enough for a poll at 14:24, not for the one at 14:15.
  s.clock.t = at('14:29:00');
  const out = await logger.poll();
  assert.deepEqual(s.calls.cg.map((p) => p.page), [1, 1, 1, 2]);
  assert.equal(out.logged, 19);
});

test('a poll in progress is shared, and a line cut short is skipped', async (t) => {
  const s = setup(t);
  const logger = s.make();
  const p = logger.poll();
  assert.equal(logger.poll(), p);
  await p;
  assert.equal(s.calls.cg.length, 1);

  const file = path.join(s.dir, 'newpools', '2026-12-06.jsonl');
  fs.appendFileSync(file, '{"type":"pool","pool":"2Kwxtm');
  s.clock.t = SENT + 5 * MIN;
  const again = s.make();
  assert.equal(again.stats().poolsToday, 19);
  await again.poll();
  assert.deepEqual(s.lines().filter((l) => !parse(l)), ['{"type":"pool","pool":"2Kwxtm']);
  assert.equal(s.rows('lp').length, 10);
});
