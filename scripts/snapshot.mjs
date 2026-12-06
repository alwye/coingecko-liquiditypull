// node scripts/snapshot.mjs <dataDir> [outFile]
// Writes a replay snapshot of a data folder (replay/record-<UTC day>.json.gz by default) and prints its size and counts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { snapshotFromDir, fitSnapshot, writeSnapshot, SNAPSHOT_MAX_BYTES } from '../src/replay.js';
import { utcDay } from '../src/util.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [dir, outFile] = process.argv.slice(2);
if (!dir) {
  console.error('Usage: node scripts/snapshot.mjs <dataDir> [outFile]');
  process.exit(2);
}
if (!fs.existsSync(path.join(dir, 'pools'))) {
  console.error(`No pools folder in ${dir}. Nothing written.`);
  process.exit(2);
}

// v1 records go through migrateV1 from src/migrate.js. Without it they are written as recorded.
async function loadMigrate() {
  try {
    const m = await import('../src/migrate.js');
    if (typeof m.migrateV1 !== 'function') throw new Error('it has no migrateV1');
    let first;
    return (p, all) => {
      if (first === undefined) first = m.firstScanAt?.(all) ?? null;
      return m.migrateV1(p, { firstScanAt: first });
    };
  } catch (e) {
    console.warn(`Not migrated to v2: src/migrate.js could not be used (${e.message}). Pool records are written as recorded.`);
    return null;
  }
}

const mb = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`;
const utc = (ms) => (Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'unknown');

const migrate = await loadMigrate();
const now = Date.now();
// Keep the file under the 5 MB cap: cut the SOL series further only when it is over. Read warnings print once.
let reads = 0;
const { snap, bytes } = fitSnapshot(
  (maxPoints) => snapshotFromDir(path.resolve(dir), { now, migrate, maxPoints, warn: reads++ === 0 ? (m) => console.warn(m) : () => {} }),
  { warn: (m) => console.warn(m) },
);

const file = path.resolve(outFile || path.join(root, 'replay', `record-${utcDay(snap.meta.to)}.json.gz`));
writeSnapshot(snap, file);

// Why a pool is left out of the record figures, first reason first. Records not migrated say it the v1 way.
const leftOut = (p) =>
  p.seenEmpty || p.seenDrained
    ? 'already empty when first seen'
    : p.lpBurned || p.walletMade === false || p.chain?.canonical
      ? 'LP burned'
      : p.coldStart
        ? 'late flags'
        : null;
const tally = (key) => {
  const out = {};
  for (const p of snap.pools) {
    const k = key(p);
    if (k) out[k] = (out[k] || 0) + 1;
  }
  return Object.entries(out).map(([k, n]) => `${n} ${k}`).join(', ') || 'none';
};
const newPools = snap.newpools.days.reduce((s, d) => s + d.pools, 0);
console.log(`${file}: ${mb(bytes)} (${mb(Buffer.byteLength(JSON.stringify(snap)))} of JSON)`);
console.log(`Recorded ${utc(snap.meta.from)} to ${utc(snap.meta.to)}.`);
console.log(`${snap.pools.length} pools: ${tally((p) => p.status)}.`);
console.log(`Not counted: ${tally(leftOut)}. Counted with the chain not read: ${snap.pools.filter((p) => !leftOut(p) && p.walletMade === null).length}.`);
console.log(`${Object.keys(snap.creators).length} creators, ${snap.events.length} events, ${snap.newpools.days.length} days of new pools (${newPools} pools).`);
if (bytes > SNAPSHOT_MAX_BYTES) {
  console.error('Still over the 5 MB cap.');
  process.exitCode = 1;
}
