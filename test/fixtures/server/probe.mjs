// Not data: loaded with --import into the replay server that test/server.test.js starts. Once the server is
// up it tries to reach PROBE_TARGET (host:port) four ways and prints one line saying what happened.
import http from 'node:http';
import net from 'node:net';

const [host, port] = String(process.env.PROBE_TARGET || '127.0.0.1:9').split(':');
const attempt = async (fn) => {
  try {
    await fn();
    return 'connected';
  } catch (e) {
    return e.message;
  }
};
const opened = (make) => new Promise((resolve, reject) => {
  const s = make(resolve);
  s.on('error', reject);
});

setTimeout(async () => {
  const out = {
    fetch: await attempt(() => fetch(`http://${host}:${port}/`)),
    http: await attempt(() => opened((ok) => http.get({ host, port: Number(port), path: '/' }, ok))),
    net: await attempt(() => opened((ok) => net.connect(Number(port), host, ok))),
    socket: await attempt(() => opened((ok) => new net.Socket().connect(Number(port), host, ok))),
  };
  process.stdout.write(`probe ${JSON.stringify(out)}\n`);
}, Number(process.env.PROBE_AFTER_MS || 300)).unref();
