import { actionIcon, element } from './watch.js';

function svg(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

// Coordinates refer to the recorded frame. The intervening mouse path is
// unknown. Only a drag has both a recorded start and a recorded end.
export function actionPlan(rows, width, height, { planned = false } = {}) {
  const stops = new Map(), segments = [], events = [];
  const inside = (x, y) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < width && y < height;
  let previous;
  function link(from, to, drag) {
    if (from && (from.x !== to.x || from.y !== to.y)) segments.push({ from, to, drag });
  }
  for (const row of rows) {
    const { x, y, from_x, from_y, type } = row;
    const confirmed = row.state === 'done' || row.state === 'replayed';
    const spatial = ['click', 'move', 'mouse', 'drag'].includes(type);
    if (!(confirmed || (planned && row.state === 'submitted')) || !spatial
        || !inside(x, y) || (type === 'drag' && !inside(from_x, from_y))) {
      events.push(row);
      if (spatial) previous = null;
      continue;
    }
    const point = { x, y };
    if (type === 'drag') {
      const origin = { x: from_x, y: from_y };
      link(previous, origin, false);
      link(origin, point, true);
    } else link(previous, point, false);
    previous = point;
    const key = x + ',' + y;
    if (!stops.has(key)) stops.set(key, []);
    stops.get(key).push(row);
  }
  return { stops: [...stops.values()], segments, events };
}

function route(segments, width, height) {
  const path = svg('svg', { class: 'action-route', viewBox: '0 0 ' + width + ' ' + height });
  for (const { from, to, drag } of segments) {
    const dx = to.x - from.x, dy = to.y - from.y;
    const group = svg('g', { transform: 'translate(' + from.x + ' ' + from.y + ') rotate(' + Math.atan2(dy, dx) * 180 / Math.PI + ')' });
    const length = Math.hypot(dx, dy);
    const unit = Math.min(length / 6, width / 90);
    const line = 'M0 0H' + length;
    const arrow = 'M' + (length / 2 - unit) + ' ' + (-unit) + 'l' + unit + ' ' + unit + 'l' + (-unit) + ' ' + unit;
    for (const shadow of [true, false]) {
      const attrs = { stroke: shadow ? '#101510' : drag ? 'var(--green)' : '#fffce4',
        'stroke-width': (drag ? 3 : 2) + (shadow ? 2 : 0), 'vector-effect': 'non-scaling-stroke' };
      group.append(svg('path', { ...attrs, d: line, 'stroke-dasharray': drag ? 'none' : '6 5' }),
        svg('path', { ...attrs, d: arrow }));
    }
    if (drag) group.append(svg('rect', { x: -unit, y: -unit, width: unit * 2, height: unit * 2,
      fill: 'var(--green)', stroke: '#101510', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' }));
    path.append(group);
  }
  return path;
}

function pointer(rows, width, height) {
  const row = rows.at(-1);
  const move = row.type === 'move' || (row.type === 'mouse' && !row.buttons);
  const drag = row.type === 'drag';
  const pin = element('div', 'action-pin');
  const x = 100 * row.x / width, y = 100 * row.y / height;
  pin.style.left = x + '%';
  pin.style.top = y + '%';
  if (row.state === 'submitted') pin.dataset.pending = '';
  if (move) pin.dataset.move = '';
  const icon = svg('svg', { viewBox: '0 0 40 40' });
  icon.append(svg('path', { d: drag ? 'M4 16h3v-4h4V9h4v2h4v2h4v10l-3 7H10L4 20Z' : 'M10 10v21l6-5 5 10 5-3-5-9 8-1Z',
    'paint-order': 'stroke', stroke: '#0b100b', 'stroke-width': 4, fill: 'currentColor' }));
  if (drag) icon.append(svg('path', { d: 'M11 12v5m4-5v5m4-3v4', stroke: '#101910', 'stroke-width': 1.8 }));
  else if (!move) icon.append(svg('path', { d: 'M3 10h3M5 4l2 2m4-5v4m7-1-3 3m-9 8-3 2',
    stroke: 'currentColor', 'stroke-width': 2.5 }));
  if (x > 75) pin.dataset.right = '';
  if (x < 25) pin.dataset.left = '';
  if (y < 20) pin.dataset.top = '';
  if (y > 85) pin.dataset.bottom = '';
  const ids = rows.length > 3 ? '#' + rows[0].n + ' +' + (rows.length - 1) : rows.map(r => '#' + r.n).join(' · ');
  pin.append(icon, element('b', 'action-badge', ids));
  return pin;
}

export function actionOverlay(layer, recording) {
  let last, w, h, playing;
  return (current, diagram, width, height, running = false) => {
    const selected = diagram ?? current;
    if (selected === last && w === width && h === height && playing === running) return;
    last = selected; w = width; h = height; playing = running;
    layer.replaceChildren();
    if (!selected || !width || !height || diagram?.length === 0) return;
    // Inspecting a replay can show the recorded outcome before its receipt.
    // Playback follows the timed states in the list instead.
    const rows = diagram ?? [current];
    const recorded = recording && !running ? rows.map(row => recording[row.n - 1]) : rows;
    const { stops, segments, events } = actionPlan(recorded, width, height, { planned: !!diagram });
    if (segments.length) layer.append(route(segments, width, height));
    for (const rows of stops) layer.append(pointer(rows, width, height));
    if (events.length) {
      const strip = element('div', 'action-events');
      for (const row of events) {
        const event = element('span', 'action-badge');
        if (row.state === 'submitted') event.dataset.pending = '';
        else if (row.state !== 'done' && row.state !== 'replayed') event.dataset.issue = '';
        event.append(actionIcon(row.type), element('b', '', '#' + row.n));
        strip.append(event);
      }
      layer.append(strip);
    }
  };
}
