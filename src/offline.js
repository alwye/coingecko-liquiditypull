// No network for this process: replay mode calls blockNetwork() before any other app module loads.
// Node built-ins only, so importing this file starts nothing.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns from 'node:dns';
import childProcess from 'node:child_process';
import workerThreads from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';

const blocked = { since: null, attempts: 0, lastAt: null, last: null };

// Attempts stopped since blockNetwork() was called: for /healthz.
export const blockedCalls = () => ({ ...blocked });

// Make every outbound call fail: fetch, WebSocket, http(s) request and get, net and tls connect, and the
// socket connect under them all (which also stops a connect function kept from before this call), UDP
// sockets, DNS queries for names, child processes and worker threads. A DNS lookup of an IP literal
// sends nothing and still answers, so a server can listen on 127.0.0.1. Returns a function that puts
// the originals back.
export function blockNetwork() {
  const fail = (what) => () => {
    blocked.attempts++;
    blocked.lastAt = Date.now();
    blocked.last = what;
    throw new Error('replay: no network');
  };
  const saved = [];
  const swap = (obj, key, fn) => {
    if (typeof obj?.[key] !== 'function') return;
    saved.push([obj, key, obj[key]]);
    obj[key] = fn;
  };
  const failFetch = fail('fetch');
  swap(globalThis, 'fetch', async () => failFetch());
  const failWs = fail('WebSocket');
  swap(globalThis, 'WebSocket', function WebSocket() { failWs(); });
  for (const [name, mod] of [['http', http], ['https', https]]) {
    swap(mod, 'request', fail(`${name}.request`));
    swap(mod, 'get', fail(`${name}.get`));
  }
  swap(net, 'connect', fail('net.connect'));
  swap(net, 'createConnection', fail('net.createConnection'));
  swap(tls, 'connect', fail('tls.connect'));
  swap(net.Socket.prototype, 'connect', fail('socket connect'));
  swap(dgram, 'createSocket', fail('dgram.createSocket'));
  for (const api of [dns, dns.promises]) {
    for (const key of Object.keys(api)) {
      if (!/^(lookup|lookupService|resolve\w*|reverse)$/.test(key)) continue;
      const original = api[key];
      const stop = fail(`dns.${key}`);
      // An IP literal is answered without a query.
      swap(api, key, key === 'lookup' ? function lookup(host, ...rest) { return net.isIP(String(host)) ? original.call(this, host, ...rest) : stop(); } : stop);
    }
  }
  for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) swap(childProcess, key, fail(`child_process.${key}`));
  const failWorker = fail('Worker');
  swap(workerThreads, 'Worker', function Worker() { failWorker(); });
  syncBuiltinESMExports();
  blocked.since ??= Date.now();
  return function restore() {
    for (const [obj, key, fn] of saved.reverse()) obj[key] = fn;
    syncBuiltinESMExports();
  };
}
