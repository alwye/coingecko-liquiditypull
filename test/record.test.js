import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { counted, notCountedReason, rowsFor, kaplanMeier, atRisk, survivalAt, pulledBy, medianMin, nextRisk, rowRisk, pulledCurve, median, summary, csv } from '../src/record.js';
import { migrateV1, firstScanAt } from '../src/migrate.js';

const MIN = 60_000;
const NOW = Date.parse('2026-12-06T12:00:00Z');
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/record/${name}`, import.meta.url), 'utf8'));
const near = (a, b, tol = 1e-12) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);

// A v2 pool flagged `ago` minutes before NOW.
function pool(name, ago, over = {}) {
  return {
    pool: name, symbol: name, baseMint: `${name}mint`, flaggedAt: NOW - ago * MIN, status: 'trading',
    walletMade: true, lpBurned: false, coldStart: false, seenEmpty: false, chain: { creator: 'W1' },
    pull: null, liq: [], emptiedAt: null, stoppedAt: null, ...over,
  };
}
const pulled = (ago, after, more = {}) => ({ status: 'pulled', pull: { at: NOW - (ago - after) * MIN, signers: null, byCreator: null, ...more } });

// Eight counted pools: pulls at 3, 10, 10, 25 and 40 min; censored at 12 (trading), 25 (stopped) and 55 (emptied).
const eight = [
  pool('A', 100, pulled(100, 3, { signers: ['W1'], byCreator: true, solOut: 12.5, shape: 'withdraw + sell' })),
  pool('B', 100, pulled(100, 10, { signers: ['W2', 'W1'], byCreator: true })),
  pool('C', 90, pulled(90, 10, { signers: ['W3'], byCreator: false })),
  pool('D', 12, { chain: { creator: 'W2', lastSig: 's1', historyFrom: 'creation' }, liq: [{ kind: 'add', byCreator: true }, { kind: 'add', byCreator: false }, { kind: 'remove', byCreator: false }] }),
  // Adopted live: its LP history is read from the flag on, so its outside adds are not counted.
  pool('E', 80, { ...pulled(80, 25), chain: { creator: 'W2', lastSig: 's3' }, liq: [{ kind: 'add', byCreator: false, at: NOW - 70 * MIN }] }),
  pool('F', 80, { status: 'stopped', stoppedAt: NOW - 55 * MIN, chain: { creator: 'W3' } }),
  pool('G', 70, { ...pulled(70, 40), walletMade: null, chain: null }),
  // Read from creation before historyFrom was kept: its history holds the add that made it.
  pool('H', 60, { status: 'emptied', emptiedAt: NOW - 5 * MIN, chain: { creator: 'W2', lastSig: 's4' }, liq: [{ kind: 'add', byCreator: true, at: NOW - 90 * MIN }] }),
];
// Listed, not counted.
const left = [
  pool('X1', 30, { ...pulled(30, -5), seenEmpty: true, coldStart: true, atFlag: { reserveUsd: 50000 }, chain: { creator: 'W1', solAtFlag: 0.2 } }),
  pool('X2', 300, { lpBurned: true, walletMade: false, status: 'emptied', emptiedAt: NOW - 200 * MIN, chain: { creator: 'P1', lastSig: 's2' }, liq: [{ kind: 'add', byCreator: false }] }),
  pool('X3', 200, { ...pulled(200, 1), coldStart: true }),
  pool('X4', 20, { walletMade: false }),
];

test('counted: one rule, and the first reason a pool is left out', () => {
  assert.deepEqual(eight.map(counted), Array(8).fill(true));
  assert.deepEqual(left.map(counted), [false, false, false, false]);
  assert.deepEqual([...eight, ...left].map(notCountedReason), [...Array(8).fill(null), 'seenEmpty', 'lpBurned', 'coldStart', 'lpBurned']);
});

test('a pool with no LP in supply at its flag and its LP history not read is left out, not called LP burned', () => {
  // src/tracker.js settleBurnt has not read the history yet: it may be a lock, or a pull after a small burn.
  const unread = pool('U1', 40, { chain: { creator: 'W4', lastSig: 's5', lpUnsettled: { poolLp: 319_293, tries: 3 } } });
  assert.deepEqual([unread.lpBurned, counted(unread), notCountedReason(unread)], [false, false, 'lpUnread']);
  // Seen empty comes first, as for any other pool.
  assert.equal(notCountedReason({ ...unread, seenEmpty: true }), 'seenEmpty');
  const s = summary([...eight, ...left, unread], NOW);
  assert.deepEqual([s.counted.n, s.notCounted.lpUnread.n, s.notCounted.lpBurned.n, s.withLate.n], [8, 1, 2, 9]);
  // Settled, it counts again.
  assert.equal(counted({ ...unread, chain: { ...unread.chain, lpUnsettled: undefined } }), true);
});

test('Kaplan-Meier by hand: 8 rows with ties and censoring', () => {
  const rows = rowsFor([...left, ...eight], NOW);
  assert.deepEqual(rows.map((r) => [r.pool, r.minutes, r.event]), [
    ['A', 3, true], ['B', 10, true], ['C', 10, true], ['D', 12, false],
    ['E', 25, true], ['F', 25, false], ['G', 40, true], ['H', 55, false],
  ]);
  const km = kaplanMeier(rows);
  assert.deepEqual([km.n, km.events], [8, 5]);
  // S(3) = 7/8; S(10) = 7/8 x 5/7 (two pulls of 7 at risk); S(25) = x 3/4 (the stopped pool
  // censored at 25 is still at risk); S(40) = x 1/2.
  assert.deepEqual(km.steps.map((s) => [s.t, s.atRisk, s.pulled]), [[3, 8, 1], [10, 7, 2], [25, 4, 1], [40, 2, 1]]);
  [0.875, 0.625, 0.46875, 0.234375].forEach((s, i) => near(km.steps[i].s, s));
  near(survivalAt(km, 2.9), 1);
  near(survivalAt(km, 10), 0.625);
  near(pulledBy(km, 5), 0.125);
  near(pulledBy(km, 15), 0.375);
  near(pulledBy(km, 30), 0.53125);
  near(pulledBy(km, 55), 0.765625); // H, censored at 55, is the last pool at risk
  assert.equal(pulledBy(km, 56), null); // no pool at risk: S is not known past the last observation
  assert.equal(pulledBy(km, 120), null);
  assert.deepEqual([0, 3, 3.5, 15, 25, 30, 55, 60].map((t) => atRisk(km, t)), [8, 8, 7, 4, 4, 2, 1, 0]);
  assert.equal(medianMin(km), 25);
  assert.equal(nextRisk(km, 0), null); // 8 at risk: under 10
  assert.equal(rowRisk(km, 0), null);
});

test('next 30 minutes by hand: 12 rows, blank under 10 at risk', () => {
  const rows = [[5, true], [5, true], [10, false], [20, true], [30, false], [35, true], [40, false], [50, true], [60, false], [60, false], [70, false], [80, false]]
    .map(([minutes, event], i) => ({ pool: `p${i}`, minutes, event }));
  const km = kaplanMeier(rows);
  // S: 5/6 at 5, 20/27 at 20, 40/63 at 35, 32/63 at 50. Never down to one half.
  [5 / 6, 20 / 27, 40 / 63, 32 / 63].forEach((s, i) => near(km.steps[i].s, s));
  assert.equal(medianMin(km), null);
  near(nextRisk(km, 0), 7 / 27); // 1 - S(30) / S(0)
  near(nextRisk(km, 5), 5 / 21); // 1 - S(35) / S(5)
  near(rowRisk(km, 10).rate, 5 / 21);
  assert.equal(rowRisk(km, 10).atRisk, 10);
  assert.equal(nextRisk(km, 15), null); // 9 at risk
  assert.equal(rowRisk(km, 15), null);
});

test('rows: a pull with no block time is an event when seen, one with no time is left out, one before the flag counts at 0', () => {
  const seen = pool('P', 40, { status: 'pulled', pull: { at: null, seenAt: NOW - 30 * MIN } });
  const untimed = pool('R', 40, { status: 'pulled', pull: { at: null, seenAt: null } });
  const rows = rowsFor([seen, untimed, pool('Q', 40, pulled(40, -0.5))], NOW);
  assert.deepEqual(rows.map((r) => [r.pool, r.minutes, r.event]), [['P', 10, true], ['R', NaN, true], ['Q', 0, true]]);
  const km = kaplanMeier(rows);
  assert.deepEqual([km.n, km.events, km.times], [2, 2, [0, 10]]);
  assert.equal(csv([seen]).split('\n')[1].split(',')[8], '2026-12-06T11:30:00.000Z');
});

// Evaluates an expression over record.js (as R) in a child process with a time limit, so a loop
// that never ends fails the test instead of hanging it.
function inChild(expr) {
  const src = new URL('../src/record.js', import.meta.url).href;
  const code = `import * as R from ${JSON.stringify(src)}; process.stdout.write(JSON.stringify(${expr}));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 5000 });
  assert.equal(r.signal, null, `no answer within 5 s: ${expr.slice(0, 60)}`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('a row with no usable time is left out instead of stalling the estimate', () => {
  const km = inChild(`R.kaplanMeier([{ pool: 'a', minutes: 5, event: true }, { pool: 'b', minutes: NaN, event: false }, { pool: 'c', minutes: 9, event: false }])`);
  assert.deepEqual(km, { n: 2, events: 1, times: [5, 9], steps: [{ t: 5, atRisk: 2, pulled: 1, s: 0.5 }] });
  // A counted pool with no flag time is still listed, but has no place on the time axis.
  const noFlag = [...eight, pool('N', 30, { flaggedAt: undefined })];
  const s = inChild(`R.summary(${JSON.stringify(noFlag)}, ${NOW})`);
  assert.deepEqual([s.counted.n, s.km.n, s.km.events, s.km.medianMin], [9, 8, 5, 25]);
  // No clock: an error, not a hang or a figure.
  assert.equal(inChild(`(() => { try { R.summary(${JSON.stringify(eight)}); return 'returned'; } catch (e) { return e.name; } })()`), 'TypeError');
});

test('summary on hand-made pools', () => {
  const s = summary([...eight, ...left], NOW);
  assert.deepEqual([s.from, s.to], [NOW - 300 * MIN, NOW]);
  assert.deepEqual(s.counted, { n: 8, pulled: 5, trading: 1, quiet: 0, emptied: 1, stopped: 1, chainUnknown: 1 });
  assert.deepEqual(s.notCounted, {
    seenEmpty: { n: 1, apiReserveUsd: 50000, vaultsRead: 1 },
    lpBurned: { n: 2, emptied: 1, trading: 1 },
    coldStart: { n: 1 },
    lpUnread: { n: 0 },
  });
  assert.deepEqual(s.km.table.map((r) => r.atRisk), [7, 4, 2, 0, 0]);
  [0.125, 0.375, 0.53125].forEach((p, i) => near(s.km.table[i].pulled, p));
  assert.deepEqual(s.km.table.slice(3).map((r) => r.pulled), [null, null]); // no pool at risk at 60 and 120 min
  assert.deepEqual([s.km.n, s.km.events, s.km.medianMin], [8, 5, 25]);
  assert.deepEqual(s.km.next30, [{ t: 0, rate: null, atRisk: 8 }, { t: 15, rate: null, atRisk: 4 }, { t: 30, rate: null, atRisk: 2 }, { t: 60, rate: null, atRisk: 0 }]);
  // With the late flag X3 (pulled 1 min in): S = 8/9, 7/9, 5/9, then 5/12 at 25.
  assert.deepEqual(s.withLate, { n: 9, medianMin: 25 });
  assert.deepEqual(s.signers, { pulls: 5, read: 3, byCreator: 2, otherWallet: 1 });
  // D and H were read from their creation; E only from its flag, so its outside add is left out.
  assert.deepEqual(s.outsideAdds, { poolsRead: 2, adds: 1 });
  // W1 made A, B and C, all pulled; W2 made D (trading), E (pulled) and H (emptied).
  assert.deepEqual(s.clusters, { makers: 3, pools: 6, wallets: 2, topWallets: [{ wallet: 'W1', pools: 3, pulled: 3 }, { wallet: 'W2', pools: 3, pulled: 1 }] });
  const empty = summary([], NOW);
  assert.deepEqual([empty.from, empty.counted.n, empty.km.medianMin, empty.withLate.n], [null, 0, null, 0]);
});

test('csv: one row per pool, UTC times, quoted fields', () => {
  const pools = [
    pool('B', 100, { ...pulled(100, 10), symbol: 'A,"B"' }),
    ...eight.slice(0, 1),
    pool('Z', 5, { symbol: '=HYPERLINK("x")' }),
    left[0],
  ];
  const lines = csv(pools).split('\n');
  assert.equal(lines.at(-1), '');
  // The attribution is on every row, so a saved file keeps it.
  const by = 'Powered by Coingecko API (https://www.coingecko.com/en/api/); pulls read on Solana';
  assert.deepEqual(lines.slice(0, -1), [
    'pool,mint,symbol,creator,flaggedAt,counted,notCountedReason,status,pulledAt,minutesToPull,signedByCreator,solOut,shape,attribution',
    `A,Amint,A,W1,2026-12-06T10:20:00.000Z,true,,pulled,2026-12-06T10:23:00.000Z,3,true,12.5,withdraw + sell,${by}`,
    `B,Bmint,"A,""B""",W1,2026-12-06T10:20:00.000Z,true,,pulled,2026-12-06T10:30:00.000Z,10,,,,${by}`,
    `X1,X1mint,X1,W1,2026-12-06T11:30:00.000Z,false,seenEmpty,pulled,2026-12-06T11:25:00.000Z,-5,,,,${by}`,
    `Z,Zmint,"'=HYPERLINK(""x"")",W1,2026-12-06T11:55:00.000Z,true,,trading,,,,,,${by}`,
  ]);
  // In replay every row also says the data is recorded (a cell with a comma in it, so quoted).
  const replayed = csv(pools, { replay: true }).split('\n').slice(1, -1);
  assert.equal(replayed.length, 4);
  for (const line of replayed) assert.ok(line.endsWith(`,"${by}; replay of recorded data, not live"`), line);
});

const ACCEPT = {
  1055: { n: 58, makers: 42, events: 49, pct: [14, 28, 43, 62, 84], risk: [50, 41, 28, 18, 7], median: 47.2, next: [43, 29, 33, 28], nextRisk: [58, 41, 28, 18], late: [69, 43.9] },
  1146: { n: 64, makers: 47, events: 60, pct: [12, 27, 46, 67, 88], risk: [56, 46, 34, 20, 7], median: 35.8, next: [46, 39, 39, 31], nextRisk: [64, 46, 34, 20], late: [75, 38.7] },
};

for (const label of ['1055', '1146']) {
  test(`the ${label} UTC copy reproduces km_check.py`, () => {
    const copy = fixture(`copy-${label}.json`);
    const want = fixture(`km-check-${label}.json`);
    const now = Date.parse(copy.now);
    const ctx = { firstScanAt: firstScanAt(copy.pools) };
    const pools = copy.pools.map((p) => migrateV1(p, ctx));

    // The same rows, pool by pool, with and without the first scan.
    const rowMap = (rows) => Object.fromEntries(rows.map((r) => [r.pool, [r.minutes, r.event]]));
    assert.deepEqual(rowMap(rowsFor(pools, now)), want.noFirst.rows);
    assert.deepEqual(rowMap(rowsFor(pools, now, (p) => counted({ ...p, coldStart: false }))), want.withFirst.rows);

    const s = summary(pools, now);
    const a = ACCEPT[label];
    assert.deepEqual([s.counted.n, s.km.n, s.km.events], [a.n, a.n, a.events]);
    assert.deepEqual(s.km.table.map((r) => r.atRisk), a.risk);
    s.km.table.forEach((r, i) => {
      near(r.pulled, want.noFirst.table[i].pulled);
      assert.ok(Math.abs(r.pulled * 100 - a.pct[i]) <= 0.5, `${r.t} min: ${r.pulled}`);
    });
    near(s.km.medianMin, want.noFirst.medianMin);
    near(s.km.medianMin, a.median, 0.05);
    assert.deepEqual(s.km.next30.map((r) => r.atRisk), a.nextRisk);
    s.km.next30.forEach((r, i) => {
      near(r.rate, want.noFirst.next30[i].rate);
      assert.ok(Math.abs(r.rate * 100 - a.next[i]) <= 0.5, `next30 at ${r.t}: ${r.rate}`);
    });
    assert.equal(s.withLate.n, a.late[0]);
    near(s.withLate.medianMin, want.withFirst.medianMin);
    near(s.withLate.medianMin, a.late[1], 0.05);

    const c = want.counts;
    assert.deepEqual(s.counted, { n: c.counted, pulled: c.countedStatusV1.drained, trading: c.countedStatusV1.trading, quiet: 0, emptied: 0, stopped: 0, chainUnknown: 0 });
    assert.deepEqual([s.notCounted.seenEmpty.n, s.notCounted.seenEmpty.vaultsRead], [c.seenDrained.n, c.seenDrained.chainSolRead]);
    near(s.notCounted.seenEmpty.apiReserveUsd, c.seenDrained.apiReserveUsd, 1e-6);
    assert.deepEqual(s.notCounted.lpBurned, { n: c.canonicalNotSeenDrained.n, emptied: c.canonicalNotSeenDrained.drained, trading: c.canonicalNotSeenDrained.trading });
    assert.deepEqual(s.notCounted.coldStart, { n: 11 });
    assert.equal(s.counted.n + s.notCounted.seenEmpty.n + s.notCounted.lpBurned.n + s.notCounted.coldStart.n, pools.length);
    assert.deepEqual({ ...s.clusters, topWallets: s.clusters.topWallets.map(({ wallet, pools: n }) => ({ wallet, pools: n })) }, { makers: a.makers, pools: c.clusters.pools, wallets: c.clusters.wallets, topWallets: c.clusters.top });
    for (const w of s.clusters.topWallets) assert.equal(w.pulled, pools.filter((p) => counted(p) && p.chain?.creator === w.wallet && p.status === 'pulled').length);
    assert.deepEqual(s.signers, { pulls: a.events, read: 0, byCreator: 0, otherWallet: 0 });
    assert.deepEqual(s.outsideAdds, { poolsRead: 0, adds: 0 });
    assert.deepEqual([s.from, s.to], [ctx.firstScanAt, now]);

    const lines = csv(pools).trim().split('\n');
    assert.equal(lines.length, pools.length + 1);
    assert.equal(lines.filter((l) => l.split(',')[5] === 'true').length, a.n);
  });
}

// The board's curve: 1 - S(t) at each whole minute, to 4 places, while at least 10 pools are at risk.
test('pulledCurve: one point a minute, equal to 1 - S(t), stopping where fewer than 10 pools are at risk (built)', () => {
  // 12 pools: pulls at 1, 2, 2, 5 and 8 min; the rest last followed at 3, 9, 12, 20, 20, 30 and 40 min.
  const rows = [1, 2, 2, 5, 8].map((m) => ({ minutes: m, event: true }))
    .concat([3, 9, 12, 20, 20, 30, 40].map((m) => ({ minutes: m, event: false })));
  const km = kaplanMeier(rows);
  const curve = pulledCurve(km);
  // At risk: 12 at t=0 and 1, 11 at t=2, 9 at t=3: the curve stops after minute 2.
  assert.deepEqual(curve.map((p) => p.t), [0, 1, 2]);
  for (const p of curve) assert.equal(p.pulled, Math.round((1 - survivalAt(km, p.t)) * 1e4) / 1e4);
  assert.deepEqual(curve.map((p) => p.pulled), [0, 0.0833, 0.25]);
  assert.equal(atRisk(km, 3), 9);
  assert.deepEqual(pulledCurve(kaplanMeier([])), []);
});

test('pulledCurve: on the 12 Dec replay it agrees with the record table and stops at 3 h (built)', async () => {
  const { loadSnapshot, ReplayStore } = await import('../src/replay.js');
  const dir = new URL('../replay/', import.meta.url);
  const file = fs.readdirSync(dir).find((f) => /^record-.*\.json\.gz$/.test(f));
  const snap = loadSnapshot(new URL(file, dir).pathname);
  const s = summary(new ReplayStore(snap).all(), snap.meta.to);
  const at = (t) => s.km.curve.find((p) => p.t === t).pulled;
  assert.equal(s.km.curve.length, 181);
  for (const r of s.km.table) near(at(r.t), r.pulled, 5e-5);
  assert.ok(at(Math.ceil(s.km.medianMin)) >= 0.5 && at(Math.floor(s.km.medianMin)) < 0.5);
});

test('median: the middle value, the mean of the two middle ones for an even count, null with none', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([null, 5, undefined, NaN]), 5);
  assert.equal(median([]), null);
});

// The board's story: a typical pool when it was picked, how long a pulled one lived, and how many wallets made them.
test('summary: medians at the pick, pool lifetime and makers on the 12 Dec replay (built)', async () => {
  const { loadSnapshot, ReplayStore } = await import('../src/replay.js');
  const dir = new URL('../replay/', import.meta.url);
  const file = fs.readdirSync(dir).find((f) => /^record-.*\.json\.gz$/.test(f));
  const snap = loadSnapshot(new URL(file, dir).pathname);
  const s = summary(new ReplayStore(snap).all(), snap.meta.to);
  assert.equal(s.atPick.n, 1905);
  assert.equal(Math.round(s.atPick.ageMin), 16);
  assert.equal(Math.round(s.atPick.reserveUsd / 1000), 75);
  assert.deepEqual([s.atPick.buyers, s.atPick.sellers], [865, 25]);
  assert.equal(Math.round(s.atPick.turnoverDay), 162);
  // What had traded through the middle pool by the time it was spotted (volume over its size), not the rule's rate a day.
  assert.equal(Math.round(s.atPick.tradedSoFar * 10) / 10, 6.8);
  assert.equal(s.life.n, 1897);
  assert.equal(Math.round(s.life.medianMin), 58);
  assert.deepEqual([s.clusters.makers, s.clusters.wallets, s.clusters.pools, s.clusters.topWallets[0].pools], [1242, 130, 793, 31]);
  // The busiest wallet pulled every one of its 31 pools here (the board says so under its heading).
  assert.equal(s.clusters.topWallets[0].pulled, 31);
  for (const w of s.clusters.topWallets) assert.ok(w.pulled <= w.pools, w.wallet);
});

test('clusters: a top wallet counts only its own pulled pools among the counted ones (built)', () => {
  const mine = [
    pool('M1', 50, { ...pulled(50, 5), chain: { creator: 'WA' } }),
    pool('M2', 50, { ...pulled(50, 6), chain: { creator: 'WA' } }),
    pool('M3', 50, { chain: { creator: 'WA' } }), // still trading
    pool('M4', 50, { ...pulled(50, 7), chain: { creator: 'WA' }, seenEmpty: true }), // not counted
    pool('M5', 50, { ...pulled(50, 8), chain: { creator: 'WB' } }),
    pool('M6', 50, { status: 'emptied', emptiedAt: NOW - 10 * MIN, chain: { creator: 'WB' } }),
  ];
  assert.deepEqual(summary(mine, NOW).clusters.topWallets, [{ wallet: 'WA', pools: 3, pulled: 2 }, { wallet: 'WB', pools: 2, pulled: 1 }]);
});
