import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { summary } from '../src/record.js';

const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/record/${name}`, import.meta.url), 'utf8'));
const V1 = fixture('v1-records.json').pools;
const PAPER = ['paper', 'paperNow', 'paperResult'];
const quiet = { info() {}, warn() {}, error() {} };

function folder(t, pools) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toll-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'pools'));
  for (const p of pools) fs.writeFileSync(path.join(dir, 'pools', `${p.pool}.json`), JSON.stringify(p));
  return dir;
}

const onDisk = (dir, pool) => JSON.parse(fs.readFileSync(path.join(dir, 'pools', `${pool}.json`), 'utf8'));
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test('store writes one file per pool and reloads them', (t) => {
  const dir = folder(t, []);
  const s = new Store(dir, { log: quiet });
  const alm = V1.find((p) => p.symbol === 'ALM');
  s.save(alm);
  assert.throws(() => s.save({ pool: '../../etc/passwd' }));
  fs.writeFileSync(path.join(dir, 'pools', 'junk.json'), '{not json');
  const again = new Store(dir, { log: quiet });
  assert.equal(again.all().length, 1);
  assert.equal(again.get(alm.pool).symbol, 'ALM');
});

test('v1 records are migrated on load with the folder\'s first scan; paper fields are dropped and never written', (t) => {
  const dir = folder(t, V1);
  const s = new Store(dir, { log: quiet });
  assert.equal(s.all().length, 6);
  for (const p of s.all()) {
    assert.equal(p.ruleVersion, 1, p.symbol);
    for (const k of [...PAPER, 'seenDrained']) assert.equal(k in p, false, `${p.symbol} ${k}`);
  }
  // ALM and MOTES were flagged in the first scan of the record (the earliest flaggedAt in the folder).
  const by = (sym) => s.all().find((p) => p.symbol === sym);
  assert.deepEqual(s.all().filter((p) => p.coldStart).map((p) => p.symbol).sort(), ['ALM', 'MOTES']);
  assert.deepEqual([by('ALM').status, by('ALM').pull.source, by('ALM').pull.signers], ['pulled', 'v1', null]);
  // Load does not write: the file is still v1 until the pool changes.
  assert.ok('paper' in onDisk(dir, by('ALM').pool));
  s.save(by('ALM'));
  const saved = onDisk(dir, by('ALM').pool);
  assert.equal(saved.ruleVersion, 1);
  for (const k of PAPER) assert.equal(k in saved, false, k);
  // A saved v2 record is not migrated again: its coldStart stays as saved.
  const again = new Store(dir, { log: quiet });
  assert.equal(again.get(by('ALM').pool).coldStart, true);
  assert.equal(again.all().filter((p) => p.coldStart).length, 2);
});

test('a v2 record with paper fields loads without them, and touch() waits for flush()', (t) => {
  const dir = folder(t, []);
  const s = new Store(dir, { log: quiet });
  const qaura = { ...V1.find((p) => p.symbol === 'QAURA') };
  const v2 = { ...new Store(folder(t, [qaura]), { log: quiet }).get(qaura.pool), paper: qaura.paper };
  fs.writeFileSync(path.join(dir, 'pools', `${v2.pool}.json`), JSON.stringify(v2));
  const loaded = new Store(dir, { log: quiet }).get(v2.pool);
  assert.equal('paper' in loaded, false);

  const p = { ...loaded, changedAt: 1796567535525 };
  s.touch(p);
  assert.equal(onDisk(dir, p.pool).changedAt, undefined);
  assert.equal(s.flush(), 1);
  assert.equal(onDisk(dir, p.pool).changedAt, 1796567535525);
  assert.equal(s.flush(), 0);
});

// The 10:55 and 11:46 UTC copies of the v1 record, loaded through Store, give km_check.py's figures.
for (const label of ['1055', '1146']) {
  test(`the ${label} UTC copy loaded through Store gives the Kaplan-Meier figures of km-check-${label}.json`, (t) => {
    const copy = fixture(`copy-${label}.json`);
    const want = fixture(`km-check-${label}.json`);
    const dir = folder(t, copy.pools);
    const s = new Store(dir, { log: quiet });
    assert.equal(s.all().length, want.counts.files);
    const sum = summary(s.all(), Date.parse(copy.now));
    assert.deepEqual([sum.counted.n, sum.km.n, sum.km.events], [want.noFirst.n, want.noFirst.n, want.noFirst.events]);
    sum.km.table.forEach((r, i) => {
      near(r.pulled, want.noFirst.table[i].pulled);
      assert.equal(r.atRisk, want.noFirst.table[i].atRisk);
    });
    near(sum.km.medianMin, want.noFirst.medianMin);
    sum.km.next30.forEach((r, i) => {
      near(r.rate, want.noFirst.next30[i].rate);
      assert.equal(r.atRisk, want.noFirst.next30[i].atRisk);
    });
    assert.equal(sum.withLate.n, want.withFirst.n);
    near(sum.withLate.medianMin, want.withFirst.medianMin);
    assert.deepEqual(sum.notCounted.coldStart, { n: 11 });
    assert.equal(sum.notCounted.lpBurned.n, want.counts.canonicalNotSeenDrained.n);
    assert.equal(sum.notCounted.seenEmpty.n, want.counts.seenDrained.n);
  });
}
