import * as f from './format.js';

const $ = (s) => document.querySelector(s);
const REFRESH_MS = 30_000;
const tpl = $('#pool-tpl');

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function link(href, text) {
  const a = el('a', '', text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

const solscan = (kind, id) => `https://solscan.io/${kind}/${encodeURIComponent(id)}`;
const gecko = (pool) => `https://www.geckoterminal.com/solana/pools/${encodeURIComponent(pool)}`;

function avatar(p) {
  const span = el('span', 'avatar', (p.symbol || '?').slice(0, 1).toUpperCase());
  if (p.image) {
    const img = new Image();
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.onload = () => { span.textContent = ''; span.append(img); };
    img.src = p.image;
  }
  return span;
}

function tollLine(p) {
  if (!p.toll || !p.rates) return 'Fee rate unknown for this pool';
  const at = p.volumeExact ? '' : 'at least ';
  return `LP fees paid by its volume: ${at}${f.usd(p.toll.lpUsd)} (${(p.rates.lpBps / 100).toFixed(2)}% of ${at}${f.usd(p.volumeUsd)})`;
}

function ownerLine(p, now) {
  if (p.canonical === true) return 'A pump.fun pool: its first liquidity came from the launch';
  const o = p.owner;
  if (!o) return 'Liquidity owner unknown';
  const asOf = p.status === 'drained' ? '' : ` (checked ${f.ago(p.ownerAt, now)})`;
  if (!o.outsideWallets) return `Liquidity: all from the pool's creator. No other wallet added any${asOf}`;
  return `Liquidity: from the creator, plus ${f.usd(o.outsideUsd)} from ${f.plural(o.outsideWallets, 'other wallet')}${asOf}`;
}

function paperLine(p, now) {
  if (!p.paper) return null;
  const stake = f.usd(p.paper.usd);
  if (p.paperResult) {
    const best = p.paperResult.best === null ? '–' : f.signedCents(p.paperResult.best);
    return `${stake} paper position: ${best} if out at the last check before the drain (fees ${f.cents(p.paperResult.feesUsd)}), ${f.signedCents(p.paperResult.worst)} if still in`;
  }
  if (p.paperNow) return `${stake} paper position from ${f.ago(p.paper.at, now)}: ${f.signedCents(p.paperNow.pnlUsd)} now (fees ${f.cents(p.paperNow.feesUsd)})`;
  return null;
}

function drainLine(p) {
  const d = p.drain;
  if (!d) return null;
  const age = p.createdAt && d.at ? ` ${f.duration(d.at - p.createdAt)} after the pool was made` : '';
  if (d.how === 'pulled') {
    const who = d.byCreator ? 'The creator' : 'A wallet';
    const steps = d.removes > 1 ? ` in ${d.removes} transactions` : '';
    return `${who} pulled ${f.usd(d.usd)} of liquidity${steps}${age}`;
  }
  if (!d.at) return 'The SOL side was already empty when we first read it';
  return `The SOL side emptied${age}. ${d.pending ? 'Looking for the remove transaction.' : 'No remove transaction found: sold out, or pulled in small pieces.'}`;
}

function card(p, now) {
  const node = tpl.content.firstElementChild.cloneNode(true);
  node.querySelector('.avatar').replaceWith(avatar(p));
  node.querySelector('.sym').textContent = p.symbol || p.name;
  node.querySelector('.tag').textContent = f.tag(p.mint);
  node.querySelector('.tag').title = p.mint || '';
  let when = `Flagged ${f.ago(p.flaggedAt, now)}${p.createdAt ? `, pool made ${f.ago(p.createdAt, now)}` : ''}`;
  if (p.status === 'drained' && p.drain) {
    if (!p.drain.at) when = `Flagged ${f.ago(p.flaggedAt, now)}; drained before that, time unknown`;
    else when = `Drained ${f.ago(p.drain.at, now)}${p.seenDrained ? '' : `, ${f.duration(p.drain.at - p.flaggedAt)} after we flagged it`}`;
  }
  node.querySelector('.when').textContent = when;

  const badge = node.querySelector('.badge');
  const badges = { trading: ['Washing', 'b-live'], drained: ['Drained', 'b-drained'], quiet: ['Quiet', 'b-quiet'], stopped: ['Not followed', 'b-quiet'] };
  const [label, cls] = p.seenDrained ? ['Already drained', 'b-quiet'] : badges[p.status] || ['', ''];
  badge.textContent = label;
  badge.className = `badge ${cls}`;

  const lines = node.querySelector('.lines');
  const add = (text, cls) => { if (text) lines.append(el('li', cls || '', text)); };
  if (p.status === 'drained') add(drainLine(p), 'strong');
  add((p.reasons || []).join(', '));
  if (p.status !== 'drained' && p.last) {
    const sol = Number.isFinite(p.last.solSideUsd) ? `, ${f.usd(p.last.solSideUsd)} of it SOL${p.last.solOnChain ? ' (read on chain)' : ''}` : '';
    add(`Liquidity at the last check, ${f.ago(p.last.at, now)}: ${f.usd(p.last.liquidityUsd ?? p.last.reserveUsd)}${sol}`);
  }
  add(ownerLine(p, now));
  add(tollLine(p));
  add(paperLine(p, now));

  const links = node.querySelector('.links');
  links.append(link(gecko(p.pool), 'Pool'));
  if (p.creator && p.canonical === false) links.append(link(solscan('account', p.creator), 'Creator'));
  if (p.drain?.tx) links.append(link(solscan('tx', p.drain.tx), 'Drain transaction'));
  return node;
}

function tile(value, label, note) {
  const t = el('div', 'tile');
  t.append(el('div', 'tile-v', value), el('div', 'tile-l', label));
  if (note) t.append(el('div', 'tile-n', note));
  return t;
}

function renderStats(b) {
  const s = b.stats;
  const pp = s.paper;
  const paperTile = pp.closed
    ? tile(`${f.signedCents(pp.closedBestUsd)} / ${f.signedCents(pp.closedWorstUsd)}`, `${f.usd(b.settings.paperLpUsd)} paper positions closed by a drain: best / worst case`, `${pp.closed} closed. ${pp.open} open: ${f.signedCents(pp.openNowUsd)} now, ${f.usd(pp.openStakedUsd)} at risk`)
    : tile(pp.open ? f.signedCents(pp.openNowUsd) : '–', `${f.usd(b.settings.paperLpUsd)} paper positions, value now`, pp.open ? `${pp.open} open, ${f.usd(pp.openStakedUsd)} at risk if pulled` : null);
  const tiles = [
    tile(String(s.trading), 'being washed now'),
    tile(String(s.drained), 'drained since we flagged them', s.counted ? `of ${s.counted} flagged while still trading` : null),
    tile(s.medianFlagToDrainMin === null ? '–' : f.duration(s.medianFlagToDrainMin * 60_000), 'median time from flag to drain', s.medianAgeAtDrainMin === null ? null : `pools were ${f.duration(s.medianAgeAtDrainMin * 60_000)} old at the drain`),
    tile(f.usd(s.lpFeesUsd), 'LP fees on the volume of flagged pools', `paid into liquidity the creator owns; the protocol kept ${f.usd(s.protocolFeesUsd)}`),
    tile(f.usd(s.outsideLiquidityUsd), 'liquidity added by anyone but the creator'),
    paperTile,
  ];
  $('#stats').replaceChildren(...tiles);
}

function renderList(sel, pools, now, empty) {
  const box = $(sel);
  if (!pools.length) {
    box.replaceChildren(el('p', 'empty', empty));
    return;
  }
  box.replaceChildren(...pools.map((p) => card(p, now)));
}

function render(b) {
  const now = b.now;
  $('#notice').hidden = !b.notice;
  $('#notice').textContent = b.notice || '';
  renderStats(b);
  let scan = b.scanFailed && !b.lastScan ? 'The first scan failed. Retrying.' : 'First scan running. It takes a minute.';
  if (b.lastScan) scan = `Last scan ${f.ago(b.lastScan.at, now)}: ${b.lastScan.candidates} busy pools read, ${f.plural(b.lastScan.washPools, 'new pool')} matched.`;
  if (b.lastCheckAt) scan += ` Followed pools last checked ${f.ago(b.lastCheckAt, now)}.`;
  $('#scan').textContent = scan;
  renderList('#live', b.live, now, 'None right now.');
  renderList('#drained', b.drained, now, 'None yet.');
  renderList('#other', b.other, now, 'None.');
}

async function refresh() {
  try {
    const res = await fetch('/api/board', { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    render(await res.json());
  } catch {
    $('#notice').hidden = false;
    $('#notice').textContent = 'Could not reach the server. Retrying.';
  }
}

refresh();
setInterval(refresh, REFRESH_MS);
