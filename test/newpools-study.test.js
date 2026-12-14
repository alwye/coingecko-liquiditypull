import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// studies/newpools-2026-12-08.json: the pool-level facts behind the README's "Why Liquidity Pull exists", one row
// per pool. Each fact is recomputed here from the rows, so the numbers and the rows cannot drift apart.
const raw = fs.readFileSync(new URL('../studies/newpools-2026-12-08.json', import.meta.url), 'utf8');
const study = JSON.parse(raw);
const R = study.rows.map((r) => Object.fromEntries(study.columns.map((c, i) => [c, r[i]])));
const T = (s) => (s === null ? null : Date.parse(s));
const age = (r) => (T(r.pullAt) - T(r.bornAt)) / 1000;
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const round = (x, d) => Number(x.toFixed(d));
const fact = (id) => study.facts.find((f) => f.id === id);
const pulled = R.filter((r) => r.pullAt);
const open = R.filter((r) => !r.pullAt);
const firstPollAt = Date.parse(study.method.poll.match(/from (\S+)\./)[1]);

test('the study starts with its attribution and has one row per pool', () => {
  assert.equal(Object.keys(study)[0], 'attribution');
  assert.match(study.attribution, /^Powered by Coingecko API \(https:\/\/www\.coingecko\.com\/en\/api\/\)/);
  assert.equal(study.rows.length, 984);
  assert.equal(new Set(R.map((r) => r.pool)).size, R.length);
  for (const row of study.rows) assert.equal(row.length, study.columns.length);
  for (const r of R) {
    assert.ok(T(r.bornAt) >= Date.parse('2026-12-07T21:00:00Z') && T(r.bornAt) < Date.parse('2026-12-08T06:00:00Z'), r.pool);
    assert.ok(r.pullAt === null || T(r.pullAt) >= T(r.bornAt), r.pool);
    assert.equal(r.openReadAt === null, r.pullAt !== null, r.pool);
  }
});

test('979 of 984 were pulled by their maker as the only signer; the 5 open were 4-9 h old at the read', () => {
  const f = fact('byMaker');
  assert.equal(f.pools, R.length);
  assert.equal(f.pulledByMakerOnlySigner, pulled.filter((r) => r.pullByCreator && r.pullOtherSigners === 0).length);
  assert.equal(f.pulledByMakerOnlySigner, 979);
  assert.equal(pulled.length, 979);
  assert.equal(f.open, open.length);
  const hours = open.map((r) => (T(r.openReadAt) - T(r.bornAt)) / 3.6e6);
  assert.deepEqual(f.openAgeAtReadH, [round(Math.min(...hours), 2), round(Math.max(...hours), 2)]);
  assert.ok(f.openAgeAtReadH[0] >= 4 && f.openAgeAtReadH[1] <= 9);
});

test('half were pulled within about 7 minutes, 880 within an hour, every pull within 6 h', () => {
  const f = fact('pullAge');
  assert.equal(f.medianPullAgeMinAllPools, round(median(R.map((r) => (r.pullAt ? age(r) : Infinity))) / 60, 2));
  assert.equal(f.pulledWithin1h, pulled.filter((r) => age(r) <= 3600).length);
  assert.equal(f.slowestPullH, round(Math.max(...pulled.map(age)) / 3600, 2));
  assert.ok(f.medianPullAgeMinAllPools > 7 && f.medianPullAgeMinAllPools < 7.5);
  assert.ok(f.pulledWithin1h / R.length > 0.89);
  assert.ok(f.slowestPullH < 6);
});

test('the 20 s collector saw pools born after its first read a median 48 s after launch; 96 of 759 were pulled by then', () => {
  const f = fact('poll');
  const after = R.filter((r) => r.pollSeenAt && T(r.bornAt) > firstPollAt);
  assert.equal(f.poolsBornAfterFirstRead, after.length);
  assert.equal(f.medianSecToPollSeen, round(median(after.map((r) => (T(r.pollSeenAt) - T(r.bornAt)) / 1000)), 1));
  assert.equal(f.pulledByPollSeen, after.filter((r) => r.pullAt && T(r.pullAt) <= T(r.pollSeenAt)).length);
  assert.deepEqual([f.poolsBornAfterFirstRead, f.medianSecToPollSeen, f.pulledByPollSeen], [759, 48, 96]);
});

test('the 694 pools still open at the log\'s first sight: median 185 buyers and $16k volume, 689 pulled', () => {
  const f = fact('openAtLogSeen');
  const seenOpen = R.filter((r) => !r.pullAt || T(r.pullAt) > T(r.logSeenAt));
  assert.equal(f.pools, seenOpen.length);
  assert.equal(f.medianBuyers24h, median(seenOpen.map((r) => r.buyers24hAtSeen ?? 0)));
  assert.equal(f.medianVolume24hUsd, round(median(seenOpen.map((r) => r.volume24hUsdAtSeen ?? 0)), 0));
  assert.equal(f.pulled, seenOpen.filter((r) => r.pullAt).length);
  assert.deepEqual([f.pools, f.medianBuyers24h, f.pulled], [694, 185, 689]);
});

test('102 pools listed at $20k or more had a 1 SOL seed, from 7 wallets, all pulled within an hour', () => {
  const f = fact('oneSolSeed');
  const one = R.filter((r) => r.reserveUsdAtSeen >= 20000 && r.seedSol === 1);
  assert.equal(f.pools, one.length);
  assert.equal(f.creators, new Set(one.map((r) => r.creator)).size);
  assert.equal(f.pulledWithin1h, one.filter((r) => r.pullAt && age(r) <= 3600).length);
  assert.deepEqual([f.pools, f.creators, f.pulledWithin1h], [102, 7, 102]);
});

test('983 of 984 mints had no authority, fee or hook; 60 pools burnt LP 11-29 s in and all 60 were pulled', () => {
  assert.equal(fact('mintClean').mintsClean, R.filter((r) => r.mintClean).length);
  assert.equal(fact('mintClean').mintsClean, 983);
  const f = fact('lpBurn');
  const burnt = R.filter((r) => r.lpBurnSec !== null);
  assert.equal(f.pools, burnt.length);
  assert.deepEqual(f.burnSecRange, [Math.min(...burnt.map((r) => r.lpBurnSec)), Math.max(...burnt.map((r) => r.lpBurnSec))]);
  assert.equal(f.pulled, burnt.filter((r) => r.pullAt).length);
  assert.equal(f.slowestPullMin, round(Math.max(...burnt.filter((r) => r.pullAt).map(age)) / 60, 2));
  assert.deepEqual([f.pools, f.pulled], [60, 60]);
  assert.ok(f.slowestPullMin < 8);
});

// Pool facts only: no local paths, no hosts, no trading or verdict words in its text (the rows are addresses).
test('the study names no local path or host and has no trading or verdict wording', () => {
  assert.doesNotMatch(raw, /\/Users\/|\/private\/|\/tmp\/|\bruns\/|127\.0\.0\.1|localhost/);
  assert.deepEqual(raw.match(/https?:\/\/[^\s")]+/g), ['https://www.coingecko.com/en/api/']);
  // Source files are named by their role and file name, not by the research run's folders.
  for (const name of Object.keys(study.sources.files)) assert.doesNotMatch(name, /\//, name);
  const { rows, ...rest } = study;
  const text = JSON.stringify(rest);
  assert.doesNotMatch(text, /\b(profits?|profitable|returns?|P&L|PnL|entry|entries|exits?|sells?|selling|sold|safe|safety|avoid|scams?|rugs?|rugged|advice)\b/i);
});

// The README states the hour figure as a count of the pools, with its share rounded, not as "9 in 10".
test('the README gives the pulls within an hour as the study counts them', () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const f = fact('pullAge');
  assert.ok(readme.includes(`and ${f.pulledWithin1h} of ${R.length} (${Math.round((f.pulledWithin1h / R.length) * 100)}%) within an hour`));
});
