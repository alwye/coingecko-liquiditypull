// Reads on Solana the whole LP-mint history of pulls taken from v1 (no signers) and of flagged
// wallet-made pools whose history was never read, and saves what it finds in their records. The same
// code the server runs on start. Refuses a folder a server is running on.
//
//   node scripts/backfill.mjs <dataDir>
import fs from 'node:fs';
import path from 'node:path';
import { runningServer } from '../src/app.js';
import { backfill, backfillLine, backfillTargets } from '../src/backfill.js';
import { log } from '../src/log.js';
import { summary } from '../src/record.js';
import { rpc, rpcStats } from '../src/solana.js';
import { Store } from '../src/store.js';

const arg = process.argv[2];
if (!arg) {
  console.error('usage: node scripts/backfill.mjs <dataDir>');
  process.exit(2);
}
const dataDir = path.resolve(arg);
if (!fs.existsSync(path.join(dataDir, 'pools'))) {
  console.error(`no pools folder in ${dataDir}`);
  process.exit(2);
}
const other = runningServer(dataDir);
if (other) {
  console.error(`a server (pid ${other}) is running on ${dataDir}; stop it first`);
  process.exit(1);
}

// Holds the folder while it runs: a server started meanwhile refuses it.
const pidFile = path.join(dataDir, 'server.pid');
fs.writeFileSync(pidFile, `${process.pid}\n`);
const release = () => {
  if (runningServer(dataDir) === process.pid) fs.rmSync(pidFile, { force: true });
};

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`${signal}: stopping after the pool being read`);
    stopping = true;
  });
}

const brief = (s) => ({
  counted: s.counted,
  notCounted: { seenEmpty: s.notCounted.seenEmpty.n, lpBurned: s.notCounted.lpBurned.n, coldStart: s.notCounted.coldStart.n },
  km: { n: s.km.n, events: s.km.events, medianMin: s.km.medianMin, pulledBy: Object.fromEntries(s.km.table.map((r) => [`${r.t}m`, r.pulled])) },
  withLate: s.withLate,
});

try {
  const store = new Store(dataDir, { log });
  const now = Date.now();
  const before = summary(store.all(), now);
  const targets = backfillTargets(store.all(), now);
  console.log(`${store.all().length} pools in ${dataDir}, ${targets.length} to read from their creation`);
  let n = 0;
  const t0 = Date.now();
  const report = await backfill({
    store,
    rpc,
    log,
    pools: targets,
    stop: () => stopping,
    onPool: (item) => {
      n++;
      const v1 = item.v1 ? ` v1 ${item.v1.at ? new Date(item.v1.at).toISOString() : '-'}` : '';
      const chain = item.chain ? ` chain ${new Date(item.chain.at).toISOString()} ${item.chain.sig?.slice(0, 8)} byCreator ${item.chain.byCreator} ${item.chain.shape ?? 'shape not read'}` : '';
      console.log(`${n}/${targets.length} ${item.outcome} ${item.symbol ?? ''} ${item.pool}${v1}${chain}`);
    },
  });
  const after = summary(store.all(), now);
  const { items, ...counts } = report;
  const lanes = Object.fromEntries(Object.entries(rpcStats().lanes).map(([k, v]) => [k, { calls: v.calls, requests: v.requests, http429: v.http429, errors: v.errors }]));
  console.log(JSON.stringify({
    seconds: Math.round((Date.now() - t0) / 1000),
    report: counts,
    rpc: lanes,
    changed: items.filter((i) => i.outcome !== 'confirmed' && i.outcome !== 'read'),
    recordBefore: brief(before),
    recordAfter: brief(after),
  }, null, 2));
  console.log(backfillLine(report));
} finally {
  release();
}
