// Routes by location.pathname: the board on '/' (the scroll story in story.js), and check.js or record.js
// on /check/<address> and /record. Every page gets the shell from ui.js (top bar with the mode pill, footer)
// and a status fed from /api/board every 10 s; in replay, once (the recording does not change). A page module
// exports render(root, ctx), called once per load with
// ctx = { path, address (on /check/, else null), api (ui.fetchJson), ui (the ui.js module) }.
import * as ui from '/ui.js';
import { story } from '/story.js';

const REFRESH_MS = 10_000;
// A replay's data does not change and its clock is stopped: one read of it is enough.
export const isReplay = (body) => body?.mode === 'replay';

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function route(path) {
  if (path === '/') return { name: 'board', address: null };
  if (path === '/record') return { name: 'record', address: null };
  if (path === '/check' || path === '/check/') return { name: 'empty', address: null };
  if (path.startsWith('/check/')) return { name: 'check', address: decode(path.slice('/check/'.length)) };
  return { name: 'missing', address: null };
}

async function page(r, root, path) {
  ui.setTitle(r.name === 'record' ? 'Track record' : `Check ${ui.short(r.address)}`);
  try {
    const mod = await import(`/${r.name}.js`);
    await mod.render(root, { path, address: r.address, api: ui.fetchJson, ui });
  } catch (e) {
    if (!(e instanceof ui.ApiError)) console.error(e);
    root.replaceChildren(ui.stateLine(`This page could not be shown. ${e?.message || ''}`.trim(), { error: true }));
  }
}

function main() {
  const path = location.pathname;
  const r = route(path);
  const root = ui.shell({ path, address: r.address, check: r.name !== 'board' });
  if (r.name === 'board') return board(root);
  ui.poll('/api/board', { every: REFRESH_MS, until: isReplay, onData: ui.setStatus, onError: ui.setStatusError });
  if (r.name === 'missing') {
    ui.setTitle('Not found');
    root.replaceChildren(notFoundLine());
    return;
  }
  if (r.name === 'empty') {
    ui.setTitle('Check');
    root.replaceChildren(ui.stateLine('Paste a token, pool or wallet address above to check it.'));
    return;
  }
  page(r, root, path);
}

// The 404 page's line, with the board linked.
export const notFoundLine = () => ui.stateLine(['No page here. Go to ', ui.link('/', 'the board'), '.']);

// ---------------------------------------------------------------- the board

// The story (public/story.js), built from the first body; later bodies (live, every 10 s) update its
// figures, the pools still trading and the last pulls. A link to /#check or /#bots from another page
// scrolls there once the story is in the page.
function board(root) {
  ui.setTitle();
  let view = null;
  ui.poll('/api/board', {
    every: REFRESH_MS,
    until: isReplay,
    onData(body) {
      if (!view) {
        view = story(body);
        root.replaceChildren(view.el);
        ui.setStatus(body);
        view.update(body);
        view.start();
        const id = decode(location.hash.slice(1));
        if (id) document.getElementById(id)?.scrollIntoView();
        return;
      }
      ui.setStatus(body);
      view.update(body);
    },
    onError(e) {
      ui.setStatusError(e);
      if (!view) root.replaceChildren(ui.stateLine(`The board could not be read. ${e.message} Trying again in ${ui.duration(ui.retryWait(e, REFRESH_MS))}.`, { error: true }));
    },
  });
}

// In a browser. Loaded in Node (test/public-check.test.js) it only exports its pure functions.
if (typeof document !== 'undefined') main();
