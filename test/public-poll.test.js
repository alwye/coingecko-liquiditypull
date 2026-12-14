// ui.poll (public/ui.js), run in Node with a stub document and fetch: a replay body ends the rounds, a live
// body does not, now() still reads after the stop, and a failed read keeps trying until a body comes.
import test from 'node:test';
import assert from 'node:assert/strict';

const doc = { hidden: false, addEventListener() {} };
globalThis.document = doc;
import module from 'node:module';
const PUB = new URL('../public/', import.meta.url).href;
// The pages import each other as '/ui.js', '/icons.js', '/story.js': served from public/.
const PAGE = /^\/[a-z]+\.js$/;
if (module.registerHooks) module.registerHooks({ resolve: (spec, ctx, next) => next(PAGE.test(spec) ? PUB + spec.slice(1) : spec, ctx) });
else module.register(`data:text/javascript,${encodeURIComponent(`export const resolve = (s, c, n) => n(/^\\/[a-z]+\\.js$/.test(s) ? ${JSON.stringify(PUB)} + s.slice(1) : s, c);`)}`);
const ui = await import('../public/ui.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EVERY = 10;

// fetch answers with the next of replies (the last one repeats); an Error in the list is a network error.
function stubFetch(replies) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (r instanceof Error) throw r;
    return { ok: true, status: 200, headers: new Headers(), json: async () => r };
  };
  return calls;
}

// A hidden tab schedules nothing, so the rounds of a test end with it.
async function settle() {
  doc.hidden = true;
  await sleep(4 * EVERY);
  doc.hidden = false;
}

test('poll: after a replay body the board is not read again; now() reads once more', async () => {
  const calls = stubFetch([{ mode: 'replay', now: 1 }]);
  const seen = [];
  const p = ui.poll('/api/board', { every: EVERY, until: (b) => b.mode === 'replay', onData: (b) => seen.push(b.mode) });
  await sleep(12 * EVERY);
  assert.equal(calls.length, 1);
  assert.deepEqual(seen, ['replay']);
  p.now();
  await sleep(12 * EVERY);
  assert.equal(calls.length, 2);
  await settle();
});

test('poll: live bodies are read every round, as before', async () => {
  const calls = stubFetch([{ mode: 'live', now: 1 }]);
  ui.poll('/api/board', { every: EVERY, until: (b) => b.mode === 'replay' });
  await sleep(12 * EVERY);
  assert.ok(calls.length >= 4, `${calls.length} reads`);
  await settle();
});

test('poll: a failed read is tried again until a replay body comes, then the rounds stop', async () => {
  const calls = stubFetch([new TypeError('fetch failed'), new TypeError('fetch failed'), { mode: 'replay', now: 1 }]);
  const errors = [];
  ui.poll('/api/board', { every: EVERY, until: (b) => b.mode === 'replay', onError: (e) => errors.push(e.kind) });
  await sleep(20 * EVERY);
  assert.deepEqual(errors, ['network', 'network']);
  assert.equal(calls.length, 3);
  await settle();
});
