// One data folder's live parts: the pool store, creator history, the new-pool logger and the tracker.
// The server and scripts build them here; the routes read them.
import fs from 'node:fs';
import path from 'node:path';
import { config as defaultConfig } from './config.js';
import { log as defaultLog } from './log.js';
import { api } from './cg.js';
import { rpc as defaultRpc, rpcStats as defaultRpcStats } from './solana.js';
import { Store } from './store.js';
import { Creators, recordLpState } from './creators.js';
import { NewPoolLogger } from './newpools.js';
import { Tracker } from './tracker.js';
import { ReplayStore } from './replay.js';

// The pid in DATA_DIR/server.pid when that process is still running, else null.
export function runningServer(dataDir) {
  let pid;
  try {
    pid = Number(fs.readFileSync(path.join(dataDir, 'server.pid'), 'utf8').trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    return e.code === 'EPERM' ? pid : null;
  }
}

export function createApp({
  dataDir = defaultConfig.dataDir, now = Date.now, cg = api, rpc = defaultRpc, rpcStats = defaultRpcStats,
  log = defaultLog, config = defaultConfig, backfillOnStart = true,
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const pidFile = path.join(dataDir, 'server.pid');
  const store = new Store(dataDir, { log });
  let tracker = null;
  // creators.json keeps the record's creators; wallets read only for checks stay in memory.
  const recordCreator = (wallet) => store.all().some((p) => p.chain?.creator === wallet);
  const newPools = new NewPoolLogger({ cg, rpc, dir: dataDir, now, log });
  // What the record already knows of a wallet pool with no LP tokens left: saves the creator lookup a history read.
  const known = (pool) => recordLpState(store.get(pool));
  const creators = new Creators({
    rpc, file: path.join(dataDir, 'creators.json'), now, log, keep: recordCreator, known, earlierLp: (pool) => newPools.lpSeen(pool),
    onChange: (wallet) => tracker?.creatorChanged(wallet),
  });
  tracker = new Tracker({ store, creators, newPools, dataDir, cg, rpc, rpcStats, now, log, config, backfillOnStart });
  let started = false;

  return {
    dataDir,
    store,
    creators,
    newPools,
    tracker,
    rpc,
    rpcStats,
    // Writes server.pid and starts the timers. Refuses when another live process holds the folder.
    start(opts) {
      const other = runningServer(dataDir);
      if (other && other !== process.pid) throw new Error(`a server (pid ${other}) is already running on ${dataDir}`);
      fs.writeFileSync(pidFile, `${process.pid}\n`);
      started = true;
      tracker.start(opts);
    },
    // Stops the timers, waits up to 10 s for running jobs, saves everything and removes server.pid.
    async stop() {
      const out = await tracker.stop();
      if (started && runningServer(dataDir) === process.pid) fs.rmSync(pidFile, { force: true });
      started = false;
      return out;
    },
    stats: () => tracker.stats(),
  };
}

// A replay of one snapshot (replay.js loadSnapshot): the store over it and a clock stopped at its end.
// No tracker, no timers and no calls; creator counts come from the snapshot.
export function createReplayApp(snapshot) {
  const store = new ReplayStore(snapshot);
  const to = snapshot.meta.to;
  return {
    mode: 'replay',
    store,
    creators: { entries: () => store.creators, snapshot: () => store.creators, get: (wallet) => store.creator(wallet) },
    now: () => to,
    replay: { from: snapshot.meta.from ?? null, to },
    state: () => store.state,
    start() {},
    async stop() {
      return { pools: 0, waited: 'done' };
    },
    stats: () => null,
  };
}
