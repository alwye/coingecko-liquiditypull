// Line icons on a 24 grid (1.75 stroke, round caps, currentColor), built as SVG so the CSP needs nothing
// more. icon(name) returns an aria-hidden <svg>; a link or button that shows only an icon carries its own
// aria-label and title.
const NS = 'http://www.w3.org/2000/svg';

function node(tag, attrs) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

const P = (d) => ['path', { d }];
const C = (cx, cy, r, fill = false) => ['circle', fill ? { cx, cy, r, fill: 'currentColor', stroke: 'none' } : { cx, cy, r }];
const R = (x, y, width, height, rx) => ['rect', { x, y, width, height, rx }];

// Each icon: a list of [tag, attrs]. filled: drawn with fill, not stroke.
const ICONS = {
  wallet: [R(3, 6, 18, 13, 3), P('M3 10H21'), C(17, 14, 1.2, true)],
  search: [C(10.5, 10.5, 6.5), P('M15.5 15.5L20 20')],
  copy: [R(8, 8, 12, 12, 2), P('M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3')],
  tick: [P('M5 12l5 5 9-10')],
  download: [P('M12 4v11'), P('M7 10l5 5 5-5'), P('M5 20h14')],
  bot: [R(5, 8, 14, 11, 3), C(9.5, 13.5, 1.1, true), C(14.5, 13.5, 1.1, true), P('M12 8V5'), C(12, 4, 1)],
  clock: [C(12, 12, 8), P('M12 8v4l3 2')],
  loop: [P('M4 12a8 8 0 1 0 2.4-5.7'), P('M4 4v4h4')],
  document: [P('M7 3h7l4 4v14H7z'), P('M14 3v4h4'), P('M9.5 12h5'), P('M9.5 16h5')],
  list: [P('M9 6h11'), P('M9 12h11'), P('M9 18h11'), C(4.5, 6, 1, true), C(4.5, 12, 1, true), C(4.5, 18, 1, true)],
  braces: [P('M9 4c-2 0-2.5 1-2.5 3s.2 3.5-2 5c2.2 1.5 2 3 2 5s.5 3 2.5 3'), P('M15 4c2 0 2.5 1 2.5 3s-.2 3.5 2 5c-2.2 1.5-2 3-2 5s-.5 3-2.5 3')],
  'arrow-right': [P('M5 12h14'), P('M13 6l6 6-6 6')],
  'chevron-down': [P('M6 9l6 6 6-6')],
  replay: [P('M4 12a8 8 0 1 0 2.4-5.7'), P('M4 4v4h4'), P('M10.5 9.5v5l4-2.5z')],
};

// Filled marks, on their own view boxes.
const MARKS = {
  // Solana's three bars, in its purple-to-green.
  solana: { box: '0 0 24 24', d: 'M6.5 5.5H21L17.5 9H3Z M3 10.25H17.5L21 13.75H6.5Z M6.5 15H21L17.5 18.5H3Z', gradient: ['#9945FF', '#14F195'] },
  // GitHub's mark (Octicons, MIT).
  github: { box: '0 0 16 16', d: 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z' },
};

export const ICON_NAMES = Object.freeze([...Object.keys(ICONS), ...Object.keys(MARKS), 'mark']);

// The site's mark: a bowl of SOL (gold) with a drop leaving it (ember).
function mark(size) {
  const s = node('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false', class: 'ico ico-mark' });
  s.append(
    node('path', { d: 'M5.5 11 Q6.5 16.5 12 16.5 Q17.5 16.5 18.5 11Z', fill: '#F2B84B' }),
    node('path', { d: 'M4 9 Q4 18 12 18 Q20 18 20 9', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round' }),
    node('path', { d: 'M3 9H21', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round' }),
    node('circle', { cx: 12, cy: 21.5, r: 1.5, fill: '#FF6B57' }),
  );
  return s;
}

let gradSeq = 0;

export function icon(name, { size = 18, cls = '' } = {}) {
  if (name === 'mark') return mark(size);
  const extra = cls ? ` ${cls}` : '';
  if (MARKS[name]) {
    const m = MARKS[name];
    const s = node('svg', { width: size, height: size, viewBox: m.box, 'aria-hidden': 'true', focusable: 'false', class: `ico ico-${name}${extra}` });
    let fill = 'currentColor';
    if (m.gradient) {
      const id = `ico-g-${++gradSeq}`;
      const g = node('linearGradient', { id, x1: 0, y1: 1, x2: 1, y2: 0 });
      g.append(node('stop', { offset: 0, 'stop-color': m.gradient[0] }), node('stop', { offset: 1, 'stop-color': m.gradient[1] }));
      const defs = node('defs', {});
      defs.append(g);
      s.append(defs);
      fill = `url(#${id})`;
    }
    s.append(node('path', { d: m.d, fill, 'fill-rule': 'evenodd' }));
    return s;
  }
  const parts = ICONS[name];
  if (!parts) throw new Error(`icon: unknown ${name}`);
  const s = node('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false', class: `ico ico-${name}${extra}`,
  });
  for (const [tag, attrs] of parts) s.append(node(tag, attrs));
  return s;
}
