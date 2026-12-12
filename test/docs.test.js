// README.md and docs/METHOD.md: every local link and image exists, every #anchor names a heading, and the
// README's dated figures match the replay file it names, so a new snapshot cannot leave them stale.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSnapshot, ReplayStore } from '../src/replay.js';
import { summary } from '../src/record.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = ['README.md', 'docs/METHOD.md'];
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens.
const slug = (h) => h.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
const anchors = (text) => new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));

test('README and docs/METHOD.md: local links and images exist, and anchors name headings', () => {
  for (const doc of DOCS) {
    const text = read(doc);
    const targets = [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/<img[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(targets.length > 3, doc);
    for (const t of targets) {
      if (/^https?:\/\//.test(t)) continue;
      const [file, anchor] = t.split('#');
      const target = file ? path.join(path.dirname(path.join(ROOT, doc)), file) : path.join(ROOT, doc);
      assert.ok(fs.existsSync(target), `${doc} links to ${t}, which does not exist`);
      if (anchor) assert.ok(anchors(fs.readFileSync(target, 'utf8')).has(anchor), `${doc} links to ${t}: no such heading`);
    }
  }
});

test('README: 2 to 4 screenshots, and no local paths', () => {
  const text = read('README.md');
  const images = new Set([...text.matchAll(/!\[[^\]]*\]\((docs\/[^)]+\.png)\)|<img[^>]*\bsrc="(docs\/[^"]+\.png)"/g)].map((m) => m[1] ?? m[2]));
  assert.ok(images.size >= 2 && images.size <= 4, `${images.size} images`);
  for (const doc of DOCS) assert.doesNotMatch(read(doc), /\/Users\/|\/private\/|\/home\//, doc);
});

test('README figures match the replay file it names', () => {
  const text = read('README.md');
  const files = fs.readdirSync(path.join(ROOT, 'replay')).filter((f) => /^record-\d{4}-\d{2}-\d{2}\.json\.gz$/.test(f)).sort();
  assert.equal(files.length, 1, 'one replay file');
  assert.ok(text.includes(`now \`${files[0]}\``), `README names ${files[0]}`);
  const snap = loadSnapshot(path.join(ROOT, 'replay', files[0]));
  const s = summary(new ReplayStore(snap).all(), snap.meta.to);
  const int = (n) => n.toLocaleString('en');
  const pct = (t) => Math.round(s.km.table.find((r) => r.t === t).pulled * 100);
  const stale = `README figures do not match replay/${files[0]}: update them from a new dated read`;
  assert.ok(text.includes(`${int(s.counted.pulled)} of the ${int(s.counted.n)} counted pools were pulled`), stale);
  assert.ok(text.includes(`Half were pulled within ${Math.round(s.km.medianMin)} minutes of the flag, ${pct(120)}% within 2 h (Kaplan-Meier, n=${int(s.km.n)})`), stale);
  assert.ok(text.includes(`its record counts ${int(s.counted.n)} of them, each flagged while it traded. The maker pulled the liquidity from ${int(s.counted.pulled)}, half within ${Math.round(s.km.medianMin)} minutes`), stale);
  assert.ok(text.includes(`${int(s.signers.byCreator)} of ${int(s.signers.read)} pull transactions were signed by the wallet that made the pool`), stale);
  assert.ok(text.includes(`${int(snap.pools.length)} pools recorded`), stale);
  const n = s.notCounted;
  assert.ok(text.includes(`lists the other ${n.seenEmpty.n + n.lpBurned.n + n.coldStart.n + n.lpUnread.n} pools`), stale);
});
