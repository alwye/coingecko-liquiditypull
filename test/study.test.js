import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';

const study = JSON.parse(fs.readFileSync(new URL('../studies/toll-2026-12-06.json', import.meta.url), 'utf8'));

const NOT_COPY = new Set(['source', 'secondRun', 'id', 'kind', 'fields']);
const BARRED = /\b(safe|safer|safety|buys?|buying|buyers?|bought|sells?|sold|selling|sales?|avoid(s|ed|ing)?|scams?|rugs?|rugged|rugpulls?|profits?|profitable)\b/i;

// Every object below the top level, with its path; the sources block is the key, not data.
function objects(node, at = '') {
  if (Array.isArray(node)) return node.flatMap((v, i) => objects(v, `${at}/${i}`));
  if (!node || typeof node !== 'object') return [];
  const below = Object.entries(node).flatMap(([k, v]) => (at === '' && k === 'sources' ? [] : objects(v, `${at}/${k}`)));
  return at === '' ? below : [[at, node], ...below];
}

function copy(node, key = '') {
  if (Array.isArray(node)) return node.flatMap((v) => copy(v, key));
  if (node && typeof node === 'object') return Object.entries(node).flatMap(([k, v]) => (NOT_COPY.has(k) ? [] : copy(v, k)));
  return typeof node === 'string' ? [[key, node]] : [];
}

const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj?.[k]]));
const rule = (id) => study.exitRules.find((r) => r.id === id);
const hasDigit = ([k, v]) => typeof v === 'string' && !NOT_COPY.has(k) && /\d/.test(v);

test('the study file parses and opens as a labelled paper test', () => {
  assert.equal(study.label, 'Recorded study');
  assert.match(study.paperLine, /^Paper test on recorded data\. /);
  assert.match(study.paperLine, /No real money\.$/);
  assert.ok(study.paperLine.includes('58 pools spotted on 6 Dec 2026, 04:52 to 09:17 UTC'));
  assert.equal(study.sample.pools, 58);
  assert.equal(study.sample.pulled + study.sample.emptied + study.sample.stillTrading, study.sample.pools);
  assert.equal(study.sources.root, 'files from the 6 Dec 2026 research run, not in this repo');
});

test('every object holding a number has a source', () => {
  for (const [at, obj] of objects(study)) {
    if (!Object.values(obj).some((v) => typeof v === 'number')) continue;
    assert.equal(typeof obj.source, 'string', `${at} has numbers but no source`);
    assert.ok(obj.source.length > 0, `${at} has an empty source`);
  }
});

test('every text with a figure in it has a source', () => {
  for (const [at, obj] of objects(study)) {
    if (Object.entries(obj).some(hasDigit)) assert.ok(obj.source, `${at} has figures in its text but no source`);
  }
  for (const entry of Object.entries(study)) {
    if (hasDigit(entry)) assert.ok(study.sources.fields[entry[0]], `/${entry[0]} has figures but no entry in sources.fields`);
  }
});

test('each source and secondRun pointer names a listed research file and a place in it', () => {
  const refs = objects(study).flatMap(([, o]) => [o.source, o.secondRun].filter((s) => typeof s === 'string'));
  refs.push(...Object.values(study.sources.fields));
  assert.ok(refs.length > 100);
  for (const r of refs.flatMap((s) => s.split('; '))) {
    const i = r.indexOf('#');
    assert.ok(i > 0 && i < r.length - 1, `bad reference: ${r}`);
    assert.ok(!r.includes(';'), `references must be joined by "; ": ${r}`);
    assert.ok(study.sources.files[r.slice(0, i)], `file not listed in sources.files: ${r}`);
  }
});

test('the figures shown on /record are present', () => {
  const rows = {
    hold5: { positions: 58, pulledBeforeExit: 10, totalUsd: -477.26 },
    hold30: { positions: 58, pulledBeforeExit: 24, totalUsd: -904.3 },
    hold60: { positions: 58, pulledBeforeExit: 32, totalUsd: -1232.97, totalUsdLaterPulls: -1338.1 },
    bestSignal: { positions: 58, pulledBeforeExit: 28, totalUsd: -1215.6 },
    holdToEnd: { positions: 58, pulledBeforeExit: 48, totalUsd: -2218.55, totalUsdLaterPulls: -2562.2 },
  };
  for (const [id, want] of Object.entries(rows)) assert.deepEqual(pick(rule(id), Object.keys(want)), want, id);
  assert.deepEqual(study.exitRules.filter((r) => r.onRecord).map((r) => r.id), Object.keys(rows));
  assert.equal(study.sample.laterPulls.pools, 4);

  assert.deepEqual(pick(study.foresight, ['positions', 'pulledBeforeExit', 'totalUsd', 'note']),
    { positions: 58, pulledBeforeExit: 0, totalUsd: 817.56, note: 'not a rule anyone can follow' });

  const tokens = {
    5: { n: 57, meanPct: -9.6 },
    30: { n: 53, meanPct: -22.3, medianPct: 11.3, wipedOut: 21 },
    60: { n: 44, meanPct: -29.3 },
  };
  for (const [min, want] of Object.entries(tokens)) {
    const row = study.tokenFromFlag.find((r) => r.exitMin === Number(min));
    assert.deepEqual(pick(row, Object.keys(want)), want, `token at the flag, out after ${min} min`);
  }
  assert.deepEqual(study.tokenFromFlag.filter((r) => r.onRecord).map((r) => r.exitMin), [5, 30, 60]);

  const why = study.why.filter((w) => w.onRecord).map((w) => w.text).join(' ');
  for (const figure of ['1.5 s', '6.4%', '35%', '17.7%']) assert.ok(why.includes(figure), figure);
});

test('every realistic exit rule lost, and the answer says how many were tested', () => {
  const realistic = study.exitRules.filter((r) => r.kind !== 'end');
  assert.equal(realistic.length, 22);
  for (const r of study.exitRules) assert.ok(r.totalUsd < 0, r.id);
  for (const r of study.tokenFromFlag) assert.ok(r.meanPct < 0, `${r.exitMin} min`);
  assert.ok(study.answer.includes('22 exit rules'));
  assert.ok(study.foresight.totalUsd > 0);
});

test('corrected figures keep what the report said', () => {
  for (const [at, obj] of objects(study)) {
    if (obj.corrected === true) assert.ok(obj.reportSaid?.source, `${at} is corrected but keeps no reportSaid`);
    if (obj.reportSaid) assert.equal(obj.corrected, true, `${at} has reportSaid but is not marked corrected`);
  }
  assert.ok(study.why.find((w) => w.id === 'breakEven').text.includes('fewer than 2.8%'));
});

test('counts stay inside the sample and no value is missing', () => {
  for (const [at, obj] of objects(study)) {
    for (const [k, v] of Object.entries(obj)) assert.ok(v !== null && v !== '', `${at}/${k} is empty`);
  }
  for (const r of [...study.exitRules, study.foresight]) {
    assert.ok(r.positions <= study.sample.pools, r.id);
    assert.ok(r.pulledBeforeExit <= r.positions, r.id);
    if ('lostToLaterPulls' in r) assert.ok(r.lostToLaterPulls <= study.sample.laterPulls.pools, r.id);
  }
});

test('copy is plain', () => {
  for (const [key, text] of copy(study)) assert.doesNotMatch(text, BARRED, key);
});

// Later pulls were read from the live record at 10:19:23 UTC (v_counts.json live_copy_at); more came after.
test('later pulls are dated with the read they come from', () => {
  const later = study.sample.laterPulls;
  assert.equal(later.checkedAt, '2026-12-06T10:19:23Z');
  assert.ok(later.to <= later.checkedAt);
  const texts = [later.note, rule('holdToEnd').note, study.checks.find((c) => c.id === 'laterPulls').text];
  for (const text of texts) assert.match(text, /10:19 UTC/, text);
});

// v_counts.json canonical: CEirCDSk (emptied) and 4p7B29rZ (still trading); both boosted (execution E17).
test('the sample holds 2 pump.fun pools, and the texts say so', () => {
  assert.equal(study.sample.pumpFunPools, 2);
  for (const [key, text] of copy(study)) assert.doesNotMatch(text, /\bthe one pump\.fun pool\b/i, key);
  const note = study.notCovered.find((n) => n.id === 'pumpFunPool');
  assert.match(note.text, /^2 of the 58 pools are pump\.fun pools\./);
  assert.ok(note.source.includes('RESEARCH.json#/reports/execution/findings/16'), note.source);
  assert.match(rule('bestSignal').note, /\b5 positions had no signal by 09:37:20 UTC/);
});

// backtest_all.json detail: marked positions in 26fLsKpw, 2FYRiL9q and HZTkvdZi; tables.txt counts 2.
test('the best signal row says how many positions were still open in pools pulled later', () => {
  const best = rule('bestSignal');
  assert.equal(best.openInLaterPulls, 3);
  assert.ok(best.openInLaterPulls <= study.sample.laterPulls.pools);
  const text = study.checks.find((c) => c.id === 'laterPullsSignals').text;
  assert.match(text, /3 of the 4 pools/);
  assert.match(text, /leaves out the third/);
});

test('the answer keeps the paper result a paper result', () => {
  assert.doesNotMatch(study.answer, /\boutside LP lost\b/);
  assert.match(study.answer, /would have lost money/);
});

test('the method gives each data window as it was fetched', () => {
  assert.match(study.method.data, /all liquidity events, and trades from 60 s before the pull to 30 min after it/);
});

// The research files are not in this repo: the study says so and names no local folder, and its text speaks
// of the second run that checked each report, not of reviewers or verdicts.
test('the sources say where they are, with no local paths and no reviewer wording', () => {
  const raw = fs.readFileSync(new URL('../studies/toll-2026-12-06.json', import.meta.url), 'utf8');
  assert.doesNotMatch(raw, /\/Users\/|\/private\/|\/tmp\/|\bruns\//);
  assert.match(study.sources.reviewed, /^Each report was checked by a second run with its own code on the same data\./);
  const shown = [...copy(study).map(([, t]) => t), study.sources.root, study.sources.format, study.sources.reviewed, ...Object.values(study.sources.files)];
  for (const t of shown) assert.doesNotMatch(t, /\b(reviewers?|verdicts?)\b/i, t);
});

// Keys are read by bots in /api/record: none says verdict or buy. The pointers' values keep RESEARCH.json's own
// paths (#/verdicts/...), since they must stay true to the file they name.
test('no key in the study is named verdict, reviewer, buy or sell', () => {
  const keys = [];
  const walk = (n) => {
    if (Array.isArray(n)) n.forEach(walk);
    else if (n && typeof n === 'object') for (const [k, v] of Object.entries(n)) (keys.push(k), walk(v));
  };
  walk(study);
  for (const k of keys) assert.doesNotMatch(k, /verdict|reviewer|buy|sell/i, k);
  assert.match(study.sources.reviewed, /secondRun points to its check of each figure/);
});

// The notes panel on /record, built by public/record.js in Node with a small stand-in for the DOM: it prints
// the notes and corrections, and no pointer into the research files (they are not in this repo).
test('the study notes on /record print no research file pointer and no reviewer or verdict wording (built)', async () => {
  class FakeNode {
    constructor(tag) { Object.assign(this, { tag, kids: [], dataset: {}, className: '' }); }
    append(...k) { this.kids.push(...k); }
    setAttribute() {}
    addEventListener() {}
    get textContent() { return this.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join(''); }
    set textContent(v) { this.kids = [String(v)]; }
  }
  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (t) => new FakeNode(t), createElementNS: (_, t) => new FakeNode(t) };
  const PUB = new URL('../public/', import.meta.url).href;
  // The pages import each other as '/ui.js', '/icons.js', '/story.js': served from public/.
  const PAGE = /^\/[a-z]+\.js$/;
  if (module.registerHooks) module.registerHooks({ resolve: (spec, ctx, next) => next(PAGE.test(spec) ? PUB + spec.slice(1) : spec, ctx) });
  else module.register(`data:text/javascript,${encodeURIComponent(`export const resolve = (s, c, n) => n(/^\\/[a-z]+\\.js$/.test(s) ? ${JSON.stringify(PUB)} + s.slice(1) : s, c);`)}`);
  const { studyNotes } = await import('../public/record.js');

  const rules = [...study.exitRules.filter((r) => r.onRecord), { ...study.foresight, id: 'foresight' }];
  const out = studyNotes(study, rules, study.tokenFromFlag.filter((x) => x.onRecord), study.why.filter((x) => x.onRecord));
  const shown = out.filter(Boolean).map((n) => n.textContent).join('\n').replace(/ /g, ' ');

  assert.ok(shown.startsWith(`Sources: ${study.sources.root}. The source of each figure in that run is in /api/record.`), shown.slice(0, 120));
  assert.ok(shown.includes('Later pulls: '), 'later pulls note');
  assert.ok(shown.includes('Corrected by the second run: the report said 3 pools.'), 'a correction');
  for (const r of rules.filter((x) => x.note && x.id !== 'foresight')) assert.ok(shown.includes(r.note), r.id);
  // Every pointer the study holds, and every file it names, stays off the page.
  const pointers = objects(study).flatMap(([, o]) => [o.source, o.secondRun, o.reportSaid?.source]).filter((x) => typeof x === 'string');
  for (const ref of [...pointers, ...Object.values(study.sources.fields)].flatMap((x) => x.split('; '))) assert.ok(!shown.includes(ref), ref);
  for (const file of Object.keys(study.sources.files)) assert.ok(!shown.includes(file), file);
  assert.doesNotMatch(shown, /\.json|\.txt|\.py|#\//);
  assert.doesNotMatch(shown, /\b(reviewers?|verdicts?)\b/i);
});
