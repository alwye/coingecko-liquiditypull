import fs from 'node:fs';
import path from 'node:path';
import { log as defaultLog } from './log.js';
import { isAddress } from './solana.js';
import { firstScanAt, migrateV1 } from './migrate.js';

// v1 fields that are dropped on load and never written.
const DROPPED = ['paper', 'paperNow', 'paperResult'];

function strip(p) {
  const out = { ...p };
  for (const k of DROPPED) delete out[k];
  return out;
}

// One JSON file per flagged pool, written atomically. v1 records are migrated on load, with the
// folder's first scan computed once over every record; they are rewritten only when they change.
export class Store {
  constructor(dir, { log = defaultLog } = {}) {
    this.root = dir;
    this.dir = path.join(dir, 'pools');
    this.log = log;
    fs.mkdirSync(this.dir, { recursive: true });
    this.pools = new Map();
    this.dirty = new Set();
    const raw = [];
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const p = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        if (isAddress(p?.pool)) raw.push(p);
      } catch (e) {
        log.warn('skipping unreadable pool file', f, e);
      }
    }
    const ctx = { firstScanAt: firstScanAt(raw) };
    for (const p of raw) this.pools.set(p.pool, p.ruleVersion === undefined ? migrateV1(p, ctx) : strip(p));
  }

  has(pool) { return this.pools.has(pool); }
  get(pool) { return this.pools.get(pool) || null; }
  all() { return [...this.pools.values()]; }

  // Changed in memory; written by the next flush().
  touch(p) {
    if (!isAddress(p?.pool)) throw new Error('bad pool address');
    this.pools.set(p.pool, p);
    this.dirty.add(p.pool);
  }

  save(p) {
    if (!isAddress(p?.pool)) throw new Error('bad pool address');
    this.pools.set(p.pool, p);
    this.dirty.add(p.pool);
    const file = path.join(this.dir, `${p.pool}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(strip(p)));
    fs.renameSync(tmp, file);
    this.dirty.delete(p.pool);
  }

  // Writes every changed pool. A pool that fails stays changed for the next flush.
  flush() {
    let saved = 0;
    for (const pool of [...this.dirty]) {
      const p = this.pools.get(pool);
      if (!p) {
        this.dirty.delete(pool);
        continue;
      }
      try {
        this.save(p);
        saved++;
      } catch (e) {
        this.log.warn('pool save failed', pool, e);
      }
    }
    return saved;
  }
}
