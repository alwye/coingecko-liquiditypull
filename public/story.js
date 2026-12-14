// The board as a story: the hook (one dot per pool, turning red as its creator pulls it), then what a pull is,
// what the app spots, how fast the pulls come, the creators who come back, whether a fast trader gets out,
// and last what to do with it (check, the bot list, pools still trading, the last pulls, the record).
// storyText(body) holds every word the story shows, in both modes, and is pure (tested in Node); the
// sections build the DOM from it. Every figure comes from /api/board's record, except the trading test,
// a constant tied to studies/trading-2026-12-14.json.
import * as ui from '/ui.js';
import { icon } from '/icons.js';

const { el, svg } = ui;
const MIN = 60_000;

// The trading test (README, 'Can you trade them?'): a rule fixed first, then run once on new pools it had
// not seen. studies/trading-2026-12-14.json: test1 891 pools, 128 trades, +3.19%; test2 540, 64, -9.39%;
// both 1,431 pools, 192 trades, -1.00%, -4.3504 SOL a day. Each bar is the average per trade, so its label
// counts trades; the pools they came from are in the title.
export const TRADE_TEST = Object.freeze({
  rows: Object.freeze([
    { label: 'first 128 trades', pct: 3.19, fig: '+3.2%', title: '128 trades in the first 891 new pools, made 13 Dec 2026, 13:00 to 19:30 UTC' },
    { label: 'next 64 trades', pct: -9.39, fig: '−9.4%', title: '64 trades in the next 540 new pools, made 13 Dec 2026, 19:30 to 23:40 UTC, by the same rule' },
    { label: 'all 192 trades', pct: -1.0, fig: '−1.0%', title: '192 trades in all 1,431 new pools. About −4.35 SOL a day at 1 SOL a trade', total: true },
  ]),
});

const n0 = (x) => (Number.isFinite(x) ? x : 0);
const fin = (x) => typeof x === 'number' && Number.isFinite(x);

// Every visible word of the story, from a board body. Pure.
export function storyText(b) {
  const replay = b?.mode === 'replay';
  const r = b?.record || {};
  const c = r.counted || {};
  const s = r.signers || {};
  const km = r.km || {};
  const at = r.atPick || {};
  const cl = r.clusters || {};
  const n = n0(c.n);
  const pulled = n0(c.pulled);
  const lit = n0(c.trading) + n0(c.quiet);
  // Counted pools neither pulled nor still trading: emptied by trades or no longer followed (live only).
  const other = Math.max(0, n0(c.n) - n0(c.pulled) - lit);
  const all = s.read > 0 && s.read === s.pulls && s.byCreator === s.read && s.pulls === pulled;
  const few = n < 10;
  const N = ui.int(n);
  const P = ui.int(pulled);
  // 'Within N minutes' is a bound, so the half-pulled time rounds up: 39.2 min reads 40.
  const m = fin(km.medianMin) ? Math.max(1, Math.ceil(km.medianMin)) : null;
  const curveAt = (t) => (Array.isArray(km.curve) ? km.curve.find((p) => p.t === t)?.pulled : undefined);
  const said = [[60, '1 h'], [120, '2 h'], [180, '3 h']].filter(([t]) => fin(curveAt(t))).map(([t, w]) => `${ui.percent(curveAt(t))} by ${w}`);
  const top = cl.topWallets?.[0];
  // Pools and wallets of the repeat creators other than the busiest one.
  const rest = n0(cl.pools) - n0(top?.pools);
  const restWallets = n0(cl.wallets) - (top ? 1 : 0);
  const buyers = fin(at.buyers) ? Math.round(at.buyers) : null;
  const sellers = fin(at.sellers) ? Math.round(at.sellers) : null;
  const unit = waffleUnit(buyers, sellers);
  return {
    hook: {
      h1: few ? 'We are watching busy new Solana pools. Too few spotted yet.'
        : all ? `We watched ${N} busy new Solana pools. Their creators pulled ${P}.`
          : `We watched ${N} busy new Solana pools. ${P} ${ui.plural(pulled, 'was', 'were')} pulled.`,
      line: few ? null : 'Each dot is one pool, where a new token trades for SOL. It turns red when its creator takes the SOL out.',
      // The red counter: 'pulled so far' while the time-lapse runs (the headline already gives the total).
      pulledLabel: 'pulled',
      playPulledLabel: 'pulled so far',
      litLabel: replay ? 'still trading when the recording ended' : 'still trading',
      playLabel: 'not pulled yet',
      aria: `${N} dots, one per pool. ${P} turn red: pulled${all ? ' by their creator' : ''}. ${ui.int(lit)} stay gold: ${replay ? 'still trading when the recording ended' : 'still trading'}.${other ? ` ${ui.int(other)} stay grey: emptied by trades or no longer followed.` : ''}`,
      lit,
      other,
      few,
    },
    how: {
      h2: 'In these pools, the creator can take the SOL out at any time.',
      line: 'Then the token has nothing to trade against.',
      frames: ['Made', 'Traded', 'Pulled'],
      proof: !(s.read > 0) ? null
        : s.read < s.pulls ? `${ui.int(s.byCreator)} of the ${ui.int(s.read)} pulls read so far were signed by the pool's creator.`
          : s.byCreator === s.read ? `All ${ui.int(s.read)} pulls were signed by the pool's creator.`
            : `${ui.int(s.byCreator)} of ${ui.int(s.read)} pulls were signed by the pool's creator.`,
    },
    spotted: {
      h2: 'Every 10 minutes, the app spots busy new pools.',
      line: 'Busy means heavy, bot-like trading.',
      // Each figure is the middle one of its own (src/record.js typical()): no single pool had them all.
      title: `When spotted, half the ${N} pools were above each figure, half below`,
      buyers,
      sellers,
      buyersLabel: 'wallets bought',
      sellersLabel: 'sold',
      // The API's total for the pool counts both sides, the token valued at the pool's own price: about
      // half of it is SOL (the middle SOL share at spotting in the 12 Dec replay is 0.500).
      usd: fin(at.reserveUsd) ? Math.round(at.reserveUsd / 1000) * 1000 : null,
      usdLabel: 'in the pool, half of it SOL',
      // Volume so far over the pool's size (not the rule's rate a day, which scales a young pool to 24 h).
      // The figure carries the ×, so the label does not say 'times'.
      turn: fin(at.tradedSoFar) ? (at.tradedSoFar < 10 ? Math.round(at.tradedSoFar * 10) / 10 : Math.round(at.tradedSoFar)) : null,
      turnLabel: 'the money in the pool, traded so far',
      age: fin(at.ageMin) ? Math.round(at.ageMin) : null,
      ageLabel: 'minutes old',
      // The waffle's key, always shown: one dot is one wallet unless there are more than 900.
      note: buyers === null || sellers === null ? null : unit > 1 ? `Each dot: ${ui.int(unit)} wallets.` : 'Each dot: one wallet.',
    },
    clock: {
      h2: few ? 'Too few pools spotted yet to time the pulls.'
        : m === null ? `Fewer than half the ${N} pools have been pulled so far.`
          : `Half the ${N} pools were pulled within ${km.medianMin < 0.5 ? 'a minute' : `${m} ${ui.plural(m, 'minute')}`} of being spotted.`,
      median: m,
      aria: m === null && !said.length ? 'Too few pools to draw yet.'
        : `Share of the ${N} pools pulled, by time after being spotted: ${[m === null ? null : `half by ${m} min`, ...said].filter(Boolean).join(', ')}.`,
    },
    again: {
      h2: fin(cl.wallets) && cl.wallets > 0 ? `${ui.int(cl.wallets)} ${ui.plural(cl.wallets, 'wallet')} made more than one of these pools.` : 'No wallet has made more than one of these pools yet.',
      // The busiest wallet, and what it did with its pools (src/record.js clusters: pulled of pools).
      line: !top ? null
        : !(top.pulled > 0) ? `One wallet made ${ui.int(top.pools)} of them.`
          : top.pulled === top.pools ? `One wallet made ${ui.int(top.pools)} of them and pulled all ${ui.int(top.pools)}.`
            : `One wallet made ${ui.int(top.pools)} of them and pulled ${ui.int(top.pulled)}.`,
      // The legend's three rows are the disc's three colours, so they add up to every pool: the busiest
      // wallet's (bright red), the other repeat wallets' (dim red), one per wallet (grey).
      top: top ? `${ui.int(top.pools)} ${ui.plural(top.pools, 'pool')} from one wallet` : null,
      ring: rest > 0 ? `${ui.int(rest)} ${ui.plural(rest, 'pool')} from the other ${restWallets > 1 ? `${ui.int(restWallets)} wallets` : 'wallet'}` : null,
      single: n - n0(cl.pools) > 0 ? `${ui.int(n - n0(cl.pools))} ${ui.plural(n - n0(cl.pools), 'pool')}, one per wallet` : null,
      topLabel: top ? `Check the wallet that made ${ui.int(top.pools)} of these pools` : null,
      topWallet: top?.wallet ?? null,
      topPools: top ? top.pools : 0,
      pools: n0(cl.pools),
      wallets: n0(cl.wallets),
    },
    // Not the 1,905 pools above: new pools made after the recording, so the line says so first.
    trade: {
      h2: 'Can a fast trader beat the pull?',
      line: 'After the recording, a rule fixed in advance traded new pools made 13 Dec in their first seconds, with no real money.',
      answer: 'Not with any rule we tested: this one lost 1% a trade overall.',
      scale: 'average per trade',
      fine: '1 SOL a trade, after pool fees, delay and the price moving as each trade fills. Priority fees not included. Not advice.',
      method: 'How it was tested',
    },
    use: {
      checkH2: 'Check a token before you trade it.',
      checkLine: replay ? 'The check shows who made a pool, and what its creator did with other pools.'
        : 'The check reads on Solana who can pull the pool, and what its creator did with other pools.',
      tryLabel: 'Try',
      tries: [
        { kind: 'pulled', label: 'a pulled pool', address: b?.pulled?.rows?.find((x) => x.kind === 'pull')?.pool ?? null },
        { kind: 'wallet', label: 'the busiest creator', address: top?.wallet ?? null },
        { kind: 'lit', label: 'a pool still trading', address: b?.trading?.[0]?.pool ?? null },
      ].filter((t) => t.address),
      botsLead: 'For bots:',
      botsChip: 'Token list',
      botsLine: replay ? 'tokens of spotted pools still trading when the recording ended, one per line.' : 'tokens of spotted pools still trading, one per line.',
      nowTitle: replay ? 'Still trading when the recording ended' : 'Still trading now',
      nowEmpty: replay ? 'No spotted pool was trading when the recording ended.' : 'No spotted pool is trading now.',
      latestTitle: replay ? 'Last pulls before the recording ended' : 'Latest pulls',
      latestEmpty: replay ? 'No pulls in the last 24 hours of the recording.' : 'No pulls in the last 24 hours.',
      record: 'Every pool and pull',
    },
  };
}

// The caption under the hook's counters while the time-lapse runs: the minutes since each pool was
// spotted (min), then the rest of the record (min < 0), then nothing (null). It names who spotted them: the
// reader meets the app's scan only two sections later.
export function hookTick(min, replay) {
  if (!fin(min)) return '';
  if (min < 0) return replay ? 'by the end of the recording' : 'by now';
  if (min < 1) return 'when the app spotted them';
  return `${ui.duration(Math.round(min) * MIN)} after the app spotted them`;
}

// How many wallets one dot of the #spotted waffle stands for: at most 900 dots.
export const waffleUnit = (buyers, sellers) => Math.max(1, Math.ceil((n0(buyers) + n0(sellers)) / 900));

// The words of a card or a row, pure.
export function spottedAgo(spottedAt, replay, now) {
  if (!fin(spottedAt)) return null;
  const d = ui.duration(Math.max(0, now - spottedAt));
  return replay ? `spotted ${d} before the end` : `spotted ${d} ago`;
}
export function afterSpotting(minutes) {
  if (!fin(minutes)) return null;
  if (minutes < 0) return 'before it was spotted';
  return `${ui.duration(minutes * MIN)} after spotting`;
}
export function signerWords(row) {
  if (row.kind === 'emptied') return 'emptied by trades';
  if (row.byCreator === true) return 'creator';
  if (row.byCreator === false) return 'another wallet';
  return 'not read';
}

// ---------------------------------------------------------------- the disc

// Dots on a sunflower disc: dot i at r = R·√((i+.5)/n), θ = i·2.39996. Dot 0 is at the centre.
const GOLDEN = 2.399963229728653;
const COL = { gold: '#F2B84B', ember: '#FF6B57', dark: '#3A3530' };

function discGeometry(box, { desk, phone }) {
  const W = Math.max(200, Math.round(box.clientWidth || 480));
  const isPhone = window.matchMedia(ui.PHONE).matches;
  const R = Math.min(isPhone ? phone : desk, (W - 16) / 2);
  const size = Math.ceil(R * 2 + 16);
  return { R, size, dot: isPhone ? 2.0 : R > 190 ? 3.0 : 2.4, dpr: Math.min(2, window.devicePixelRatio || 1) };
}
const posOf = (i, n, R, c) => {
  const r = R * Math.sqrt((i + 0.5) / n);
  const t = i * GOLDEN;
  return [c + r * Math.cos(t), c + r * Math.sin(t)];
};
function sizeCanvas(canvas, g) {
  canvas.width = Math.round(g.size * g.dpr);
  canvas.height = Math.round(g.size * g.dpr);
  canvas.style.width = `${g.size}px`;
  canvas.style.height = `${g.size}px`;
}
function haloSprite(r, dpr) {
  const s = Math.ceil(r * 2.6 * 2 * dpr);
  const c = document.createElement('canvas');
  c.width = s;
  c.height = s;
  const x = c.getContext('2d');
  const g = x.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0, 'rgba(242,184,75,0.35)');
  g.addColorStop(1, 'rgba(242,184,75,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, s, s);
  return c;
}

// The hook's disc. play() runs the record as a time-lapse: a dot turns red as the share pulled by that minute
// (km.curve) passes its place in a fixed shuffle; after the curve's last minute the rest land, up to
// `pulled`. `other` dots (emptied by trades or no longer followed) stay grey. onCount(k, min) gets the
// number pulled and the minute shown: min < 0 after the curve's last minute, null once the play is over.
// Still: the last frame at once.
export function hookDisc({ n, pulled, other = 0, curve, label, ms = 5200, onCount = null }) {
  const box = el('div', { class: 'disc', role: 'img', 'aria-label': label });
  const canvas = el('canvas', { class: 'disc-c', 'aria-hidden': 'true' });
  box.append(canvas);
  const pts = (Array.isArray(curve) ? curve : []).filter((p) => fin(p?.t) && fin(p?.pulled));
  const total = Math.max(0, Math.round(n) || 0);
  const done = Math.min(total, Math.max(0, Math.round(pulled) || 0));
  const grey = Math.max(0, total - Math.min(total - done, Math.max(0, Math.round(other) || 0)));
  const rank = new Uint32Array(total);
  const order = Array.from({ length: total }, (_, i) => i);
  let seed = 1905;
  for (let i = total - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const j = seed % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  order.forEach((dot, k) => { rank[dot] = k; });
  const turnedAt = new Float64Array(total).fill(-1);
  const tEnd = pts.length ? pts.at(-1).t : 0;
  const share = (t) => {
    if (!pts.length) return 0;
    if (t >= tEnd) return pts.at(-1).pulled;
    let lo = 0;
    let hi = pts.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t <= t) lo = mid;
      else hi = mid;
    }
    const a = pts[lo];
    const z = pts[hi];
    return a.pulled + ((z.pulled - a.pulled) * (t - a.t)) / (z.t - a.t || 1);
  };
  let g = null;
  let halo = null;
  let dark = 0;
  let clock = 0;
  let fade = 1;
  let pulse = 0; // 0..1 over the pulse of the dots still lit, after the play
  function layout() {
    g = discGeometry(box, { desk: 230, phone: 150 });
    sizeCanvas(canvas, g);
    halo = haloSprite(g.dot, g.dpr);
  }
  function paint() {
    if (!g) layout();
    const ctx = canvas.getContext('2d');
    ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
    ctx.clearRect(0, 0, g.size, g.size);
    const c = g.size / 2;
    const hs = (g.dot * 2.6 * 2);
    ctx.globalAlpha = fade;
    const grow = pulse > 0 ? 1 + 0.35 * Math.sin(Math.PI * ((pulse * 2) % 1)) : 1;
    for (let i = 0; i < total; i++) {
      const [x, y] = posOf(i, total, g.R, c);
      if (rank[i] < dark) {
        const flash = turnedAt[i] >= 0 && clock - turnedAt[i] < 420;
        ctx.beginPath();
        if (flash) {
          ctx.fillStyle = COL.ember;
          ctx.arc(x, y, g.dot * 1.15, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.strokeStyle = 'rgba(255,107,87,0.5)';
          ctx.lineWidth = 1;
          ctx.arc(x, y, g.dot * 0.85, 0, Math.PI * 2);
          ctx.stroke();
        }
      } else if (rank[i] >= grey) {
        ctx.beginPath();
        ctx.fillStyle = COL.dark;
        ctx.arc(x, y, g.dot * 0.8, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.drawImage(halo, x - hs / 2, y - hs / 2, hs, hs);
        ctx.beginPath();
        ctx.fillStyle = COL.gold;
        ctx.arc(x, y, g.dot * (dark >= done && done > 0 ? grow : 1), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }
  function setDark(k, at, min) {
    if (k > dark) for (let i = 0; i < total; i++) if (rank[i] >= dark && rank[i] < k) turnedAt[i] = at;
    dark = k;
    onCount?.(k, min);
  }
  let raf = 0;
  let running = false;
  function finish() {
    cancelAnimationFrame(raf);
    running = false;
    fade = 1;
    setDark(done, -1, null);
    pulse = 0;
    paint();
    box.classList.add('dim');
  }
  // From the first dot: fade in (0.3 to 0.7 s), the curve's minutes (82% of ms), the rest, then two pulses.
  function play() {
    cancelAnimationFrame(raf);
    box.classList.remove('dim');
    if (ui.still() || !pts.length) {
      finish();
      return;
    }
    running = true;
    dark = 0;
    turnedAt.fill(-1);
    onCount?.(0, 0);
    let ended = false;
    const t0 = performance.now();
    const lead = 700;
    const split = 0.82;
    const pulseMs = 2400;
    const frame = (now) => {
      const e = now - t0;
      fade = Math.min(1, Math.max(0, (e - 300) / 400));
      clock = e - lead;
      const k = clock / ms;
      if (k <= 0) {
        paint();
      } else if (k < 1) {
        let count;
        let min;
        if (k < split) {
          min = (k / split) * tEnd;
          count = Math.min(done, Math.round(share(min) * total));
        } else {
          min = -1;
          const from = Math.min(done, Math.round(share(tEnd) * total));
          count = Math.round(from + (done - from) * ((k - split) / (1 - split)));
        }
        setDark(count, clock, min);
        paint();
      } else {
        if (!ended) {
          ended = true;
          setDark(done, clock, null);
        }
        box.classList.add('dim');
        pulse = Math.min(1, (clock - ms) / pulseMs);
        paint();
        if (pulse >= 1) {
          pulse = 0;
          paint();
          running = false;
          return;
        }
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
  }
  let lastW = 0;
  const ro = new ResizeObserver(() => {
    const w = Math.round(box.clientWidth);
    if (w && w !== lastW) {
      lastW = w;
      layout();
      if (!running) paint();
    }
  });
  ro.observe(box);
  box.play = play;
  box.finish = finish;
  box.destroy = () => {
    ro.disconnect();
    cancelAnimationFrame(raf);
  };
  return box;
}

// Which group dot i of the creators' disc is in: the busiest wallet's pools (bright red, the legend's first
// row), the other repeat wallets' (dim red, the second), one pool per wallet (grey, the third).
export const creatorsKind = (i, top, pools) => (i < top ? 'top' : i < pools ? 'rest' : 'single');

// The creators' disc (#again): the same dots in index order, the busiest wallet's pools at the centre, then
// the rest of the repeat creators', then everyone else's. play() lights them from the centre out.
function creatorsDisc({ n, top, pools, label }) {
  const box = el('div', { class: 'disc disc-again', role: 'img', 'aria-label': label });
  const canvas = el('canvas', { class: 'disc-c', 'aria-hidden': 'true' });
  const rings = svg('svg', { class: 'disc-rings', 'aria-hidden': 'true', focusable: 'false' });
  box.append(canvas, rings);
  let g = null;
  let lit = 0;
  const color = (i) => ({ top: COL.ember, rest: 'rgba(255,107,87,0.45)', single: COL.dark })[creatorsKind(i, top, pools)];
  function layout() {
    g = discGeometry(box, { desk: 200, phone: 140 });
    sizeCanvas(canvas, g);
    rings.setAttribute('width', g.size);
    rings.setAttribute('height', g.size);
    rings.setAttribute('viewBox', `0 0 ${g.size} ${g.size}`);
    const c = g.size / 2;
    const circ = (k, cls) => svg('circle', { cx: c, cy: c, r: (g.R * Math.sqrt(k / n) + g.dot + 1.5).toFixed(1), class: cls, pathLength: 1 });
    rings.replaceChildren(...(top > 0 ? [circ(top, 'ring ring-top')] : []), ...(pools > top ? [circ(pools, 'ring ring-all')] : []));
  }
  function paint() {
    if (!g) layout();
    const ctx = canvas.getContext('2d');
    ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
    ctx.clearRect(0, 0, g.size, g.size);
    const c = g.size / 2;
    for (let i = 0; i < Math.min(lit, n); i++) {
      const [x, y] = posOf(i, n, g.R, c);
      ctx.beginPath();
      ctx.fillStyle = color(i);
      ctx.arc(x, y, g.dot, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  let raf = 0;
  function finish() {
    cancelAnimationFrame(raf);
    lit = n;
    paint();
    box.classList.add('in-rings');
  }
  function play() {
    if (ui.still()) {
      finish();
      return;
    }
    const t0 = performance.now();
    const frame = (now) => {
      const k = Math.min(1, (now - t0) / 1400);
      lit = Math.round(n * k * k);
      paint();
      if (k < 1) raf = requestAnimationFrame(frame);
      else box.classList.add('in-rings');
    };
    raf = requestAnimationFrame(frame);
  }
  let lastW = 0;
  const ro = new ResizeObserver(() => {
    const w = Math.round(box.clientWidth);
    if (w && w !== lastW) {
      lastW = w;
      layout();
      paint();
    }
  });
  ro.observe(box);
  box.play = play;
  box.finish = finish;
  box.destroy = () => {
    ro.disconnect();
    cancelAnimationFrame(raf);
  };
  return box;
}

// ---------------------------------------------------------------- sections

const attr = () => el('p', 'st-attr', ui.attribution());
const stHead = (tag, id, text, line) => [el(tag, { class: 'st-h', id }, text), line ? el('p', 'st-line', line) : null];

function section(id, cls, ...kids) {
  return el('section', { class: `st ${cls}`, id, 'aria-labelledby': `${id}-h` }, el('div', 'st-in', kids));
}

// The hook. While the time-lapse runs, the counters say how many are pulled so far and not pulled yet, and a
// caption says how long after the app spotted them; once it ends, the record's figures and labels. The
// labels keep two lines of room (story.css .cnt-label), so the hook does not move when they change.
const hookSig = (b) => {
  const c = b.record?.counted || {};
  const curve = b.record?.km?.curve;
  return [c.n, c.pulled, c.trading, c.quiet, Array.isArray(curve) ? curve.length : 0, Array.isArray(curve) ? curve.at(-1)?.pulled : null].join('|');
};
function hookSection(t, b) {
  const c = b.record?.counted || {};
  const darkFig = el('span', 'cnt-fig ember', ui.int(c.pulled));
  const litFig = el('span', 'cnt-fig gold', ui.int(t.hook.lit));
  const litLabel = el('span', 'cnt-label', t.hook.litLabel);
  const darkLabel = el('span', 'cnt-label', t.hook.pulledLabel);
  const tick = el('p', { class: 'cnt-tick', 'aria-hidden': 'true' }, '');
  const art = el('div', 'hook-art');
  const makeDisc = (tt, bb) => {
    const cc = bb.record?.counted || {};
    const shown = n0(cc.n) - tt.hook.other;
    return hookDisc({
      n: n0(cc.n), pulled: cc.pulled, other: tt.hook.other, curve: bb.record?.km?.curve, label: tt.hook.aria,
      onCount: (k, min) => {
        darkFig.textContent = ui.int(k);
        if (min === null) {
          litFig.textContent = ui.int(tt.hook.lit);
          darkLabel.textContent = tt.hook.pulledLabel;
          litLabel.textContent = tt.hook.litLabel;
          tick.textContent = '';
        } else {
          litFig.textContent = ui.int(Math.max(0, shown - k));
          darkLabel.textContent = tt.hook.playPulledLabel;
          litLabel.textContent = tt.hook.playLabel;
          tick.textContent = hookTick(min, bb.mode === 'replay');
        }
      },
    });
  };
  let disc = t.hook.few ? null : makeDisc(t, b);
  let sig = hookSig(b);
  if (disc) art.append(disc);
  const again = el('button', { type: 'button', class: 'replay-btn', 'aria-label': 'Play again', title: 'Play again' }, icon('replay', { size: 18 }));
  again.addEventListener('click', () => disc?.play());
  const h1 = el('h1', { class: 'hook-h', id: 'hook-h' }, t.hook.h1);
  const line = el('p', 'hook-line', t.hook.line || '');
  const counters = el('div', 'counters',
    el('p', 'cnt', el('span', 'cnt-top', el('span', 'glyph ring-g', ''), darkFig), darkLabel),
    el('p', 'cnt', el('span', 'cnt-top', el('span', 'glyph disc-g', ''), litFig), litLabel));
  const foot = el('div', 'hook-foot', ui.attribution({ class: 'st-attr-i' }), disc && !ui.still() ? again : null);
  const down = el('a', { href: '#how', class: 'down', 'aria-label': 'Read on' }, icon('chevron-down', { size: 22 }));
  const sec = el('section', { class: `st hook${disc ? '' : ' no-disc'}`, id: 'hook', 'aria-labelledby': 'hook-h' },
    el('div', 'hook-in', el('div', 'hook-text', h1, line, counters, tick, foot), art, down));
  return {
    el: sec,
    start: () => disc?.play(),
    update(nt, nb) {
      h1.textContent = nt.hook.h1;
      line.textContent = nt.hook.line || '';
      const playing = disc && !disc.classList.contains('dim');
      // Live: new figures redraw the disc at its last frame, once the time-lapse is over.
      const s2 = hookSig(nb);
      if (s2 !== sig && !playing && !nt.hook.few) {
        const d2 = makeDisc(nt, nb);
        art.replaceChildren(d2);
        disc?.destroy();
        disc = d2;
        sec.classList.remove('no-disc');
        if (!again.isConnected && !ui.still()) foot.append(again);
        d2.finish();
        sig = s2;
      }
      if (!playing) {
        darkFig.textContent = ui.int(nb.record?.counted?.pulled);
        darkLabel.textContent = nt.hook.pulledLabel;
        litFig.textContent = ui.int(nt.hook.lit);
        litLabel.textContent = nt.hook.litLabel;
      }
    },
    destroy: () => disc?.destroy(),
  };
}

// #how: three frames, made, traded, pulled.
let frameSeq = 0;
export function frame(kind, label) {
  const id = `pool-clip-${++frameSeq}`;
  const s = svg('svg', { viewBox: '0 0 120 130', class: `pf pf-${kind}`, 'aria-hidden': 'true', focusable: 'false' });
  const clip = svg('clipPath', { id }, svg('circle', { cx: 60, cy: 72, r: 31 }));
  const wallet = svg('g', { class: 'pf-wallet', transform: 'translate(8 8) scale(0.92)' },
    svg('rect', { x: 3, y: 6, width: 18, height: 13, rx: 3 }), svg('path', { d: 'M3 10H21' }), svg('circle', { cx: 17, cy: 14, r: 1.2, class: 'pf-fill' }));
  // The clip sits on a group, so the SOL level's scale does not squash the circle it is cut to.
  const sol = svg('g', { 'clip-path': `url(#${id})` }, svg('rect', { x: 28, y: 40, width: 32, height: 64, class: 'pf-sol' }));
  const token = svg('rect', { x: 60, y: 40, width: 32, height: 64, class: 'pf-token', 'clip-path': `url(#${id})` });
  const rim = svg('circle', { cx: 60, cy: 72, r: 32, class: 'pf-rim' });
  s.append(svg('defs', null, clip), token, sol, rim, wallet);
  if (kind === 'made') {
    s.append(svg('path', { d: 'M22 32 L40 50', class: 'pf-link', pathLength: 1 }));
    s.append(svg('text', { x: 36, y: 22, class: 'pf-t pf-t-ember' }, 'creator'));
    s.append(svg('text', { x: 44, y: 120, class: 'pf-t', 'text-anchor': 'middle' }, 'SOL'));
    s.append(svg('text', { x: 76, y: 120, class: 'pf-t', 'text-anchor': 'middle' }, 'token'));
  }
  // Traded: the red wallet is still the creator; 'traders' sits under the lower right blue dot.
  if (kind === 'traded') {
    s.append(svg('text', { x: 36, y: 22, class: 'pf-t pf-t-ember' }, 'creator'));
    s.append(svg('text', { x: 118, y: 121, class: 'pf-t pf-t-peri', 'text-anchor': 'end' }, 'traders'));
  }
  if (kind === 'traded' || kind === 'pulled') {
    for (const [x, y] of [[12, 52], [108, 52], [12, 104], [108, 104]]) {
      const dx = 60 - x;
      const dy = 72 - y;
      const k = 10 / Math.hypot(dx, dy);
      s.append(svg('g', { class: 'pf-trader' },
        svg('line', { x1: x + dx * k * 0.6, y1: y + dy * k * 0.6, x2: x + dx * k * 1.6, y2: y + dy * k * 1.6, class: 'pf-flow' }),
        svg('circle', { cx: x, cy: y, r: 4, class: 'pf-peri' })));
    }
  }
  if (kind === 'pulled') {
    s.append(svg('path', { d: 'M44 50 L26 30', class: 'pf-arrow' }), svg('path', { d: 'M26 38 L25 29 L34 30', class: 'pf-arrow' }));
    s.append(svg('circle', { cx: 40, cy: 19, r: 7, class: 'pf-blob' }));
  }
  return el('figure', `pf-box pf-box-${kind}`, s, el('figcaption', 'pf-cap', label));
}

function howSection(t) {
  const proof = el('p', 'st-proof', icon('solana', { size: 16 }), el('span', null, t.how.proof || ''));
  proof.title = 'Signer read from each pull transaction on Solana';
  const frames = el('div', 'frames', t.how.frames.map((label, i) => frame(['made', 'traded', 'pulled'][i], label)));
  proof.hidden = !t.how.proof;
  const sec = section('how', 'how', ...stHead('h2', 'how-h', t.how.h2, t.how.line), frames, proof);
  return {
    el: sec,
    art: frames,
    update(nt) {
      proof.lastChild.textContent = nt.how.proof || '';
      proof.hidden = !nt.how.proof;
    },
  };
}

// #spotted: the middle values when spotted: wallets that bought and sold (a waffle), and money in the pool
// against what had traded through it so far (a dot, and a ring that many times its area).
function waffle(buyers, sellers) {
  const unit = waffleUnit(buyers, sellers);
  const nb = Math.round(buyers / unit);
  const ns = sellers > 0 ? Math.max(1, Math.round(sellers / unit)) : 0;
  const cols = 30;
  const pitch = 8;
  const rows = Math.ceil((nb + ns) / cols);
  const s = svg('svg', { viewBox: `0 0 ${cols * pitch} ${rows * pitch}`, class: 'waffle', 'aria-hidden': 'true', focusable: 'false' });
  for (let row = 0; row < rows; row++) {
    const gRow = svg('g', { class: 'w-row' });
    gRow.style.setProperty('--d', `${Math.round((row / rows) * 1000)}ms`);
    for (let col = 0; col < cols; col++) {
      const i = row * cols + col;
      if (i >= nb + ns) break;
      gRow.append(svg('circle', { cx: col * pitch + pitch / 2, cy: row * pitch + pitch / 2, r: pitch * 0.35, class: i < nb ? 'w-b' : 'w-s' }));
    }
    s.append(gRow);
  }
  return { el: s, unit };
}

const turnText = (x) => `${x < 10 ? (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '') : ui.int(x)}×`;
// A figure that counts up when its card is seen: the number readers and find-in-page get is in a hidden
// span from the start; the animated one is hidden from them.
function countFig(to, fmt, counts, played) {
  const fig = el('span', { class: 'leg-fig', 'aria-hidden': 'true' }, played ? fmt(to) : fmt(0));
  if (!played) counts.push([fig, to, fmt]);
  return [fig, el('span', 'vh', fmt(to))];
}
function spottedCard(sp, played) {
  const panels = [];
  const counts = [];
  if (fin(sp.buyers) && fin(sp.sellers)) {
    const w = waffle(sp.buyers, sp.sellers);
    const [bFig, bVh] = countFig(sp.buyers, ui.int, counts, played);
    const [sFig, sVh] = countFig(sp.sellers, ui.int, counts, played);
    panels.push(el('div', 'sp-panel sp-wallets',
      w.el,
      el('div', 'legend',
        el('p', 'leg', el('span', 'glyph peri-g', ''), bFig, bVh, el('span', 'leg-label', sp.buyersLabel)),
        el('p', 'leg', el('span', 'glyph white-g', ''), sFig, sVh, el('span', 'leg-label', sp.sellersLabel)),
        sp.note ? el('p', 'leg-note', sp.note) : null)));
  }
  if (fin(sp.usd) || fin(sp.turn)) {
    // The larger circle is 56 units; the other has 1/k of its area.
    const k = fin(sp.turn) && sp.turn > 0 ? sp.turn : 1;
    const ring = k >= 1 ? 56 : 56 * Math.sqrt(k);
    const dot = k >= 1 ? Math.max(2.5, 56 / Math.sqrt(k)) : 56;
    const s = svg('svg', { viewBox: '0 0 140 140', class: 'money', 'aria-hidden': 'true', focusable: 'false' },
      svg('circle', { cx: 70, cy: 70, r: ring.toFixed(1), class: 'm-ring' }),
      svg('circle', { cx: 70, cy: 70, r: dot.toFixed(1), class: 'm-dot' }));
    const [turnFig, turnVh] = fin(sp.turn) ? countFig(sp.turn, turnText, counts, played) : [null, null];
    panels.push(el('div', 'sp-panel sp-money', s,
      el('div', 'legend',
        fin(sp.usd) ? el('p', 'leg', el('span', 'glyph disc-g', ''), el('span', 'leg-fig', `$${ui.int(sp.usd)}`), el('span', 'leg-label', sp.usdLabel)) : null,
        fin(sp.turn) ? el('p', 'leg', el('span', 'glyph ringgold-g', ''), turnFig, turnVh, el('span', 'leg-label', sp.turnLabel)) : null,
        fin(sp.age) ? el('p', 'leg', el('span', 'glyph', icon('clock', { size: 14 })), el('span', 'leg-fig', ui.int(sp.age)), el('span', 'leg-label', sp.ageLabel)) : null)));
  }
  const card = panels.length ? el('div', 'sp-card', el('p', 'sp-title', sp.title), el('div', 'sp-grid', panels)) : null;
  return { card, counts };
}
const spottedSig = (sp) => [sp.title, sp.buyers, sp.sellers, sp.usd, sp.turn, sp.age, sp.note].join('|');
function spottedSection(t) {
  let played = false;
  let { card, counts } = spottedCard(t.spotted, false);
  let sig = spottedSig(t.spotted);
  // The reveal marks this wrapper, so a redrawn card keeps its shown state.
  const wrap = el('div', 'sp-wrap', card);
  const sec = section('spotted', 'spotted', ...stHead('h2', 'spotted-h', t.spotted.h2, t.spotted.line), wrap, attr());
  return {
    el: sec,
    art: card ? wrap : null,
    play() {
      played = true;
      for (const [node, to, fmt] of counts) ui.countUp(node, to, fmt || ui.int, 1100);
    },
    update(nt) {
      const s2 = spottedSig(nt.spotted);
      if (s2 === sig) return;
      sig = s2;
      ({ card, counts } = spottedCard(nt.spotted, played));
      wrap.replaceChildren(...(card ? [card] : []));
    },
  };
}

// #clock: the share pulled by each minute after being spotted, drawn left to right.
export function storyCurve(curve, medianMin, aria) {
  const pts = (Array.isArray(curve) ? curve : []).filter((p) => fin(p?.t) && fin(p?.pulled));
  const box = el('div', { class: 'scurve', role: 'img', 'aria-label': aria });
  if (pts.length < 2) {
    box.append(el('p', 'state', 'Too few pools to draw yet.'));
    return box;
  }
  const tMax = pts.at(-1).t;
  function draw() {
    const W = Math.max(280, Math.round(box.clientWidth || 640));
    const phone = window.matchMedia(ui.PHONE).matches;
    const H = phone ? 220 : 300;
    const m = { l: 12, r: 18, t: 18, b: 30 };
    const x = (t) => m.l + (t / 180) * (W - m.l - m.r);
    const y = (v) => H - m.b - v * (H - m.t - m.b);
    const s = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true', focusable: 'false' });
    s.append(svg('line', { x1: m.l, x2: W - m.r, y1: y(0), y2: y(0), class: 'sc-base' }));
    s.append(svg('line', { x1: m.l, x2: W - m.r, y1: y(0.5), y2: y(0.5), class: 'sc-half' }));
    s.append(svg('text', { x: m.l, y: y(0.5) - 7, class: 'sc-tick' }, 'half'));
    for (const [t, w] of [[0, 'spotted'], [60, '1 h'], [120, '2 h'], [180, '3 h']]) {
      s.append(svg('text', { x: x(t), y: H - 8, class: 'sc-tick', 'text-anchor': t === 0 ? 'start' : 'middle' }, w));
    }
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)} ${y(p.pulled).toFixed(1)}`).join(' ');
    s.append(svg('path', { d: `${line} L${x(tMax).toFixed(1)} ${y(0)} L${x(0)} ${y(0)} Z`, class: 'sc-area' }));
    s.append(svg('path', { d: line, class: 'sc-line', fill: 'none', pathLength: 1 }));
    if (fin(medianMin) && medianMin <= tMax) {
      const mx = x(medianMin);
      s.append(svg('g', { class: 'sc-med' },
        svg('path', { d: `M${mx.toFixed(1)} ${y(0.5)} L${mx.toFixed(1)} ${y(0)}`, class: 'sc-drop', fill: 'none' }),
        svg('circle', { cx: mx, cy: y(0.5), r: 5, class: 'sc-dot' }),
        svg('text', { x: mx + 10, y: y(0.5) + 20, class: 'sc-note' }, `${Math.max(1, Math.ceil(medianMin))} min`)));
    }
    const last = pts.at(-1);
    s.append(svg('g', { class: 'sc-end' },
      svg('circle', { cx: x(last.t), cy: y(last.pulled), r: 4, class: 'sc-enddot' }),
      svg('text', { x: x(last.t), y: y(last.pulled) - 12, class: 'sc-note', 'text-anchor': 'end' }, `${ui.percent(last.pulled)} by ${last.t >= 180 ? '3 h' : `${Math.round(last.t)} min`}`)));
    box.replaceChildren(s);
  }
  let lastW = 0;
  const ro = new ResizeObserver(() => {
    const w = Math.round(box.clientWidth);
    if (w && w !== lastW) {
      lastW = w;
      draw();
    }
  });
  ro.observe(box);
  box.destroy = () => ro.disconnect();
  return box;
}

const clockSig = (b) => {
  const km = b.record?.km || {};
  return [km.n, km.medianMin, Array.isArray(km.curve) ? km.curve.length : 0, Array.isArray(km.curve) ? km.curve.at(-1)?.pulled : null].join('|');
};
function clockSection(t, b) {
  const km = b.record?.km || {};
  let curve = storyCurve(km.curve, km.medianMin, t.clock.aria);
  let sig = clockSig(b);
  const h2 = el('h2', { class: 'st-h', id: 'clock-h' }, t.clock.h2);
  const wrap = el('div', 'sc-wrap', curve);
  const sec = section('clock', 'clock', h2, wrap, attr());
  return {
    el: sec,
    art: wrap,
    update(nt, nb) {
      h2.textContent = nt.clock.h2;
      const s2 = clockSig(nb);
      if (s2 === sig) return;
      sig = s2;
      const k2 = nb.record?.km || {};
      const c2 = storyCurve(k2.curve, k2.medianMin, nt.clock.aria);
      wrap.replaceChildren(c2);
      curve.destroy?.();
      curve = c2;
    },
    destroy: () => curve.destroy?.(),
  };
}

const againLabel = (a) => [a.h2, a.line, a.top && `${a.top}.`, a.ring && `${a.ring}.`, a.single && `${a.single}.`].filter(Boolean).join(' ');
const againSig = (a, n) => [n, a.h2, a.line, a.top, a.ring, a.single, a.topWallet].join('|');
// The busiest wallet's legend row links to its check.
function againLegend(a) {
  const topRow = !a.top ? null
    : a.topWallet ? el('p', 'leg', el('span', 'glyph ember-g', ''),
      el('a', { href: ui.checkHref(a.topWallet), class: 'leg-link', 'aria-label': a.topLabel, title: `Check this wallet: ${ui.short(a.topWallet)}` }, el('span', null, a.top), icon('wallet', { size: 16 })))
      : el('p', 'leg', el('span', 'glyph ember-g', ''), el('span', null, a.top));
  return [
    topRow,
    a.ring ? el('p', 'leg', el('span', 'glyph emberdim-g', ''), el('span', null, a.ring)) : null,
    a.single ? el('p', 'leg leg-quiet', el('span', 'glyph dark-g', ''), el('span', null, a.single)) : null,
  ];
}
function againSection(t, b) {
  const makeDisc = (a, n) => (n > 0 && a.wallets > 0 ? creatorsDisc({ n, top: a.topPools, pools: a.pools, label: againLabel(a) }) : null);
  let n = n0(b.record?.counted?.n);
  let disc = makeDisc(t.again, n);
  let sig = againSig(t.again, n);
  let played = false;
  const h2 = el('h2', { class: 'st-h', id: 'again-h' }, t.again.h2);
  const line = el('p', 'st-line', t.again.line || '');
  line.hidden = !t.again.line;
  const legend = el('div', 'again-leg', againLegend(t.again));
  const art = el('div', 'again-art', disc);
  const sec = section('again', 'again', h2, line, el('div', 'again-grid', art, legend));
  return {
    el: sec,
    art: disc ? art : null,
    play() {
      played = true;
      disc?.play();
    },
    update(nt, nb) {
      const n2 = n0(nb.record?.counted?.n);
      const s2 = againSig(nt.again, n2);
      if (s2 === sig) return;
      sig = s2;
      n = n2;
      h2.textContent = nt.again.h2;
      line.textContent = nt.again.line || '';
      line.hidden = !nt.again.line;
      legend.replaceChildren(...againLegend(nt.again).filter(Boolean));
      const d2 = makeDisc(nt.again, n);
      art.replaceChildren(...(d2 ? [d2] : []));
      disc?.destroy();
      disc = d2;
      if (played) disc?.finish();
    },
    destroy: () => disc?.destroy(),
  };
}

function tradeSection(t) {
  const rows = TRADE_TEST.rows.map((r) => {
    const bar = el('span', `tb-bar ${r.pct >= 0 ? 'tb-pos' : 'tb-neg'}`);
    const row = el('div', { class: `tb-row${r.total ? ' tb-total' : ''}`, title: r.title },
      el('span', 'tb-label', r.label),
      el('span', 'tb-plot', el('span', 'tb-zero', ''), bar, el('span', `tb-fig ${r.pct >= 0 ? 'tb-fig-pos' : 'tb-fig-neg'}`, r.fig)));
    // The longest bar (-9.39%) is 45% of the plot.
    row.style.setProperty('--w', `${((Math.abs(r.pct) / 9.39) * 45).toFixed(1)}%`);
    return row;
  });
  const bars = el('div', 'tbars', el('p', 'tb-scale', el('span', 'tb-label', ''), el('span', 'tb-plot', el('span', 'tb-scale-t', t.trade.scale))), rows);
  const fine = el('p', 'st-fine', el('span', null, t.trade.fine), ui.outLink(ui.SOURCE.tradeTest, [icon('document', { size: 15 }), el('span', null, t.trade.method)], { class: 'st-method' }));
  const sec = section('trade', 'trade', ...stHead('h2', 'trade-h', t.trade.h2, t.trade.line), bars, el('p', 'tb-answer', t.trade.answer), fine, attr());
  return { el: sec, art: bars };
}

// #use: the check, the bot list, pools still trading, the last pulls, the record.
function tryChip(tr) {
  const g = tr.kind === 'wallet' ? icon('wallet', { size: 15 }) : el('span', `glyph ${tr.kind === 'pulled' ? 'ring-g' : 'disc-g'}`, '');
  return el('a', { href: ui.checkHref(tr.address), class: 'chip', title: tr.address }, g, el('span', null, tr.label));
}

function copyLink(path) {
  const btn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Copy link', title: 'Copy link' }, icon('copy', { size: 16 }));
  btn.addEventListener('click', async () => {
    if (await ui.writeClipboard(new URL(path, location.origin).href)) {
      btn.replaceChildren(icon('tick', { size: 16 }));
      btn.title = 'Copied';
      ui.announce('Link copied');
    } else {
      btn.title = 'Could not copy';
      ui.announce('Could not copy');
    }
    setTimeout(() => {
      btn.replaceChildren(icon('copy', { size: 16 }));
      btn.title = 'Copy link';
    }, 1500);
  });
  return btn;
}

// A token name that shows up more than once among the cards and rows gets the start of its pool's address,
// so two different pools named alike do not read as one.
function symOf(row, dups) {
  const sym = row.symbol || ui.short(row.mint || row.pool);
  return row.symbol && dups.has(row.symbol) ? `${sym} ${String(row.pool).slice(0, 4)}` : sym;
}

function nowCard(row, t, replay, now, dups) {
  const pts = Array.isArray(row.spark) ? row.spark : [];
  const label = pts.length >= 2 ? `SOL in the pool, read on Solana ${ui.utcTime(pts[0][0])} to ${ui.utcTime(pts.at(-1)[0])}` : 'No SOL read since it was spotted';
  const spark = ui.sparkline(pts, { width: 220, height: 40, label, max: row.solAtFlag, area: true });
  spark.classList.add('spark-gold');
  const sym = symOf(row, dups);
  return el('article', 'now-card',
    el('a', { href: ui.checkHref(row.pool), class: 'now-sym', title: row.name || null }, sym),
    spark,
    el('p', 'now-sol', fin(row.solNow) ? el('span', 'now-fig', ui.sol(row.solNow)) : el('span', 'muted', 'not read'), el('span', 'muted', ' in the pool')),
    el('p', 'now-meta', icon('clock', { size: 14 }), el('span', null, spottedAgo(row.flaggedAt, replay, now) || '')),
    el('p', 'now-links',
      el('a', { href: ui.checkHref(row.pool), class: 'ico-link', 'aria-label': `Check ${sym}`, title: `Check ${sym}` }, icon('search', { size: 17 })),
      row.mint ? ui.solscanLink('token', row.mint, null, { title: `${sym} on Solscan` }) : null,
      ui.geckoLink(row.pool, null, { title: `${sym} on GeckoTerminal` })));
}

function pullRow(row, dups) {
  const m = row.minutesToPull;
  const track = el('span', 'mini', el('span', 'mini-track', ''), el('span', 'mini-start', ''));
  if (fin(m) && m >= 0) {
    const dot = el('span', `mini-end${m > 180 ? ' over' : ''}`, '');
    dot.style.setProperty('--x', `${(Math.min(m, 180) / 180) * 100}%`);
    track.append(dot);
  }
  const who = signerWords(row);
  const sym = symOf(row, dups);
  const time = el('span', { class: 'pr-time', title: ui.utcTime(row.time, { seconds: true, day: 'always' }) }, ui.utcTime(row.time));
  return el('li', { class: `pr${row.kind === 'pull' ? ' is-pull' : ' is-emptied'}`, data: { key: `${row.pool}:${row.time}` } },
    el('span', 'pr-sym', el('span', `glyph ${row.kind === 'pull' ? 'ring-g' : 'grey-g'}`, ''), ui.link(ui.checkHref(row.pool), sym, { class: 'pr-a', title: row.mint || row.pool })),
    el('span', 'pr-when', track, el('span', 'pr-after', afterSpotting(m) || '')),
    el('span', `pr-who who-${row.byCreator === true ? 'creator' : row.byCreator === false ? 'other' : 'none'}`, row.byCreator === true ? icon('wallet', { size: 15 }) : null, who),
    time,
    el('span', 'pr-links',
      row.sig ? ui.solscanLink('tx', row.sig, null, { title: `${sym} pull transaction on Solscan` }) : null,
      ui.geckoLink(row.pool, null, { title: `${sym} on GeckoTerminal` })));
}

// For bots: the token list (plain text, one per line), a button that copies its link, and the JSON.
export function botsLinks(u) {
  return el('span', 'bots-links',
    ui.link('/api/flags.txt', [icon('list', { size: 15 }), el('span', null, u.botsChip)], { class: 'chip' }),
    copyLink('/api/flags.txt'),
    ui.link('/api/flags', 'JSON', { class: 'chip' }));
}

function useSection(t) {
  const check = ui.checkRow({ board: true });
  const tries = el('p', 'tries');
  const nowTitle = el('span', null, t.use.nowTitle);
  const nowCount = el('span', 'count-chip', '');
  const nowGrid = el('div', 'now-grid');
  const latestTitle = el('span', null, t.use.latestTitle);
  const latest = el('ol', 'pulls');
  const botsLine = el('span', 'bots-line', t.use.botsLine);
  const sec = el('section', { class: 'st use', id: 'use', 'aria-label': 'Use it' }, el('div', 'st-in',
    el('div', { class: 'check-card', id: 'check' },
      el('h2', { class: 'st-h', id: 'check-h' }, t.use.checkH2),
      el('p', 'st-line', t.use.checkLine),
      check, tries),
    el('div', { class: 'bots', id: 'bots' },
      icon('bot', { size: 20 }), el('strong', null, t.use.botsLead), botsLine,
      botsLinks(t.use)),
    el('div', 'now',
      el('h3', { class: 'use-h', id: 'now-h' }, el('span', 'glyph disc-g', ''), nowTitle, nowCount),
      nowGrid),
    el('div', 'latest',
      el('h3', { class: 'use-h', id: 'latest-h' }, el('span', 'glyph ring-g', ''), latestTitle),
      latest),
    el('p', 'use-links',
      el('a', { href: '/record', class: 'use-link' }, icon('arrow-right', { size: 16 }), el('span', null, t.use.record)),
      el('a', { href: '/api/record.csv', class: 'use-link', download: 'liquiditypull-record.csv' }, icon('download', { size: 16 }), el('span', null, 'CSV'))),
    attr()));
  let seen = null;
  let lastSig = null;
  return {
    el: sec,
    update(nt, b) {
      const replay = b.mode === 'replay';
      const now = ui.clock.now();
      const rows = Array.isArray(b.trading) ? b.trading : [];
      const pulls = (Array.isArray(b.pulled?.rows) ? b.pulled.rows : []).slice(0, 6);
      // A read that changes nothing shown leaves the links alone (and a reader's focus on them); only the
      // 'spotted … ago' times move.
      const sig = JSON.stringify([replay, nt.use.tries, rows.map((r) => [r.pool, r.symbol, r.solNow, r.spark?.length]), pulls.map((r) => [r.pool, r.time, r.byCreator])]);
      if (sig === lastSig) {
        for (const [i, r] of rows.entries()) {
          const meta = nowGrid.children[i]?.querySelector('.now-meta span');
          if (meta) meta.textContent = spottedAgo(r.flaggedAt, replay, now) || '';
        }
        return;
      }
      lastSig = sig;
      const active = sec.contains(document.activeElement) ? document.activeElement : null;
      const focusKey = active ? `${active.getAttribute('href') || ''}|${active.getAttribute('aria-label') || active.textContent}` : null;
      tries.replaceChildren(...(nt.use.tries.length ? [el('span', 'muted', nt.use.tryLabel), ...nt.use.tries.map(tryChip)] : []));
      botsLine.textContent = nt.use.botsLine;
      nowTitle.textContent = nt.use.nowTitle;
      latestTitle.textContent = nt.use.latestTitle;
      const names = [...rows, ...pulls].map((r) => r.symbol).filter(Boolean);
      const dups = new Set(names.filter((x, i) => names.indexOf(x) !== i));
      nowCount.textContent = ui.int(rows.length);
      nowGrid.replaceChildren(...(rows.length ? rows.map((r) => nowCard(r, nt, replay, now, dups)) : [el('p', 'state', nt.use.nowEmpty)]));
      latest.replaceChildren(...(pulls.length ? pulls.map((r) => pullRow(r, dups)) : [el('li', 'state', nt.use.latestEmpty)]));
      // Live: a row that was not there at the last read gets an ember edge for 10 s.
      if (!replay && seen) {
        for (const li of latest.children) {
          if (li.dataset.key && !seen.has(li.dataset.key)) {
            li.classList.add('is-new');
            setTimeout(() => li.classList.remove('is-new'), 10_000);
          }
        }
      }
      seen = new Set([...latest.children].map((li) => li.dataset.key).filter(Boolean));
      if (focusKey && !sec.contains(document.activeElement)) {
        const back = [...sec.querySelectorAll('a, button')].find((x) => `${x.getAttribute('href') || ''}|${x.getAttribute('aria-label') || x.textContent}` === focusKey);
        back?.focus({ preventScroll: true });
      }
    },
  };
}

// ---------------------------------------------------------------- the board

export function story(b) {
  const t = storyText(b);
  const parts = [hookSection(t, b), howSection(t), spottedSection(t), clockSection(t, b), againSection(t, b), tradeSection(t), useSection(t)];
  const root = el('div', 'story', parts.map((p) => p.el));
  return {
    el: root,
    // Once in the page: the hook plays, and each section reveals (and plays) as it scrolls in.
    start() {
      if (ui.still()) document.documentElement.classList.add('still');
      parts[0].start();
      for (const p of parts.slice(1)) {
        ui.reveal(p.el.querySelector('.st-in') || p.el);
        if (p.art) ui.reveal(p.art, p.play ? () => setTimeout(p.play, ui.still() ? 0 : 150) : null, { cls: 'in', threshold: 0.35, margin: '0px' });
      }
    },
    update(nb) {
      const nt = storyText(nb);
      for (const p of parts) p.update?.(nt, nb);
    },
    destroy() {
      for (const p of parts) p.destroy?.();
    },
  };
}
