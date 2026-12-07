// node scripts/snapshot.mjs <dataDir> [outFile]
// Writes a replay snapshot of a data folder (replay/record-<UTC day>.json.gz by default) and prints its size and counts.
// Every v1 record is migrated as the server migrates it; without src/migrate.js nothing is written.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

let m;
let replay;
try {
  m = await import('../src/migrate.js');
  if (typeof m.migrateV1 !== 'function' || typeof m.firstScanAt !== 'function') throw new Error('it has no migrateV1 or firstScanAt');
  replay = await import('../src/replay.js');
} catch (e) {
  console.error(`src/migrate.js could not be used (${e.message}). A snapshot of v1 records would replay wrong figures. Nothing written.`);
  process.exit(1);
}
const { snapshotFromDir, fitSnapshot, writeSnapshot, SNAPSHOT_MAX_BYTES } = replay;
const { utcDay } = await import('../src/util.js');

let first;
const migrate = (p, all) => {
  if (first === undefined) first = m.firstScanAt(all) ?? null;
  return m.migrateV1(p, { firstScanAt: first });
};

const mb = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`;
const utc = (ms) => (Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'unknown');

const now = Date.now();
// Keep the file under the 5 MB cap: cut the SOL series further only when it is over. Read warnings print once.
let reads = 0;
const { snap, bytes } = fitSnapshot(
  (maxPoints) => snapshotFromDir(path.resolve(dir), { now, migrate, maxPoints, warn: reads++ === 0 ? (msg) => console.warn(msg) : () => {} }),
  { warn: (msg) => console.warn(msg) },
);
const file = path.resolve(outFile || path.join(root, 'replay', `record-${utcDay(snap.meta.to)}.json.gz`));
if (bytes > SNAPSHOT_MAX_BYTES) {
  console.error(`Still over the 5 MB cap at ${mb(bytes)}. Nothing written; ${file} is unchanged.`);
  process.exit(1);
}
writeSnapshot(snap, file);

// Why a pool is left out of the record figures, first reason first.
const leftOut = (p) => (p.seenEmpty ? 'already empty when first seen' : p.lpBurned || p.walletMade === false ? 'LP burned' : p.coldStart ? 'late flags' : null);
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
console.log(`${Object.keys(snap.creators).length} creators, ${snap.events.length} events, ${snap.newpools.days.length} days of new pools (${newPools} pools), ${snap.state.gaps.length} watch gaps.`);
