import { actionIcon, element, mouseButtons } from './watch.js';
import { through } from './replay-model.js';

function svg(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

// A dispatch track is authoritative even when empty. Only legacy recordings
// need inferred button lifetimes and synthetic drag endpoints.
export function cursorTrack(rows, width, height, gaps = [], pointer) {
  const points = [], presses = [];
  const inside = (x, y) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x < width && y >= 0 && y < height;
  let held = 0;
  if (pointer) {
    for (const { at, x, y, buttons } of pointer) {
      if (!inside(x, y)) continue;
      if (buttons & ~held) presses.push({ at, x, y });
      points.push({ at, x, y, held: buttons });
      held = buttons;
    }
  } else for (const [i, row] of rows.entries()) {
    const { type, from_x, from_y, seekAt: at, state, variant } = row;
    if (!['click', 'move', 'mouse', 'drag'].includes(type) ||
        !['done', 'replayed', 'submitted'].includes(state)) continue;
    let { x, y } = row;
    const previous = held;
    if (type === 'mouse') {
      held = row.buttons & 7;
      if (x == null && y == null && points.length) ({ x, y } = points.at(-1));
    }
    if (!inside(x, y)) continue;
    const stop = Math.min(rows[i + 1]?.seekAt ?? Infinity, row.received ?? Infinity);
    const buttons = mouseButtons(row);
    if (type === 'drag') {
      if (!inside(from_x, from_y)) continue;
      const end = Math.max(at, Math.min(stop, at + 1000));
      presses.push({ at, x: from_x, y: from_y });
      points.push({ at, x: from_x, y: from_y, held: held | buttons },
        { at: end, x, y, held, dragEnd: true });
    } else if (type === 'click') {
      // High-level gestures don't record individual down/up events. Keep
      // taps readable, with a visible release between double-clicks.
      const double = variant === 'double';
      const hold = variant === 'long' || variant === 'menu';
      const duration = hold ? 600 : double ? 280 : 120;
      const until = Math.min(at + duration, stop > at ? stop : Infinity);
      const second = double ? at + (until - at) * 0.6 : null;
      presses.push({ at, x, y, duration: double ? second - at : 300 });
      if (double && second < stop) presses.push({ at: second, x, y });
      points.push({ at, x, y, held, buttons, until, second });
    } else {
      if (held & ~previous) presses.push({ at, x, y });
      points.push({ at, x, y, held });
    }
  }
  points.sort((a, b) => a.at - b.at);
  presses.sort((a, b) => a.at - b.at);
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1], q = points[i];
    const distance = Math.hypot((q.x - p.x) / width, (q.y - p.y) / height);
    // Never stretch a recorded drag across its initial hold. Smooth only
    // the short interval between consecutive dispatched moves.
    const travel = pointer && p.held ? 16 : Math.min(340, 140 + 240 * distance);
    const rest = Math.min(p.until ?? p.at, p.at + (q.at - p.at) * 0.7);
    q.start = q.dragEnd ? p.at : Math.max(rest, q.at - travel);
  }
  return (time, reduced = false) => {
    const i = through(points, time), p = points[i - 1], q = points[i];
    if (!p || gaps.some(([start, end]) => p.at < end && time >= start)) return null;
    let { x, y } = p;
    if (!reduced && q && time > q.start && !gaps.some(([start, end]) => p.at < end && q.at >= start)) {
      const t = (time - q.start) / (q.at - q.start);
      const eased = t * t * (3 - 2 * t);
      x += (q.x - x) * eased;
      y += (q.y - y) * eased;
    }
    let buttons = p.held;
    if (time < p.until) {
      const phase = (time - p.at) / (p.until - p.at);
      if (p.second === null || phase < 0.4 || time >= p.second) buttons |= p.buttons;
    }
    // Keep the ripple at the press location, even if the pointer has
    // already started a drag or moved on to the next action.
    const press = presses[through(presses, time) - 1];
    const pos = { x, y, buttons };
    const phase = press && (time - press.at) / (press.duration ?? 300);
    if (press && phase < 1 && !gaps.some(([start, end]) => press.at < end && time >= start)) {
      pos.ripple = { x: press.x, y: press.y, phase };
    }
    return pos;
  };
}

// The video clock drives every frame, including after a seek or a stall.
// The action list can keep its lower-frequency timeupdate cadence.
export function replayCursor(layer, video, replay) {
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const ripple = svg('svg', { viewBox: '0 0 58 84', class: 'replay-ripple', fill: 'none' });
  const outline = svg('circle', { cx: 2, cy: 2, stroke: '#080808', 'stroke-width': 7, opacity: 0.7 });
  const ring = svg('circle', { cx: 2, cy: 2, stroke: 'white', 'stroke-width': 3.5 });
  ripple.append(outline, ring);
  const cursor = svg('svg', { viewBox: '0 0 58 84', class: 'replay-pointer',
    stroke: '#080808', 'stroke-width': 3, 'stroke-linejoin': 'round', fill: 'white' });
  const arrow = svg('path', { d: 'M2 2L5 27L12 21L18 33L24 30L18 18L28 17Z' });
  const mouse = svg('g', {});
  const left = svg('path', { d: 'M2 27V22A20 20 0 0 1 22 2V27Z', stroke: 'none' });
  const right = svg('path', { d: 'M22 2A20 20 0 0 1 42 22V27H22Z', stroke: 'none' });
  const wheel = svg('rect', { x: 17, y: 6, width: 10, height: 18, rx: 5 });
  const body = { x: 2, y: 2, width: 40, height: 54, rx: 20 };
  // Paint the outline last so the button fills cannot cover its inner half.
  mouse.append(svg('rect', { ...body, stroke: 'none' }), left, right,
    svg('path', { d: 'M2 27H42M22 2V27', fill: 'none' }), wheel,
    svg('rect', { ...body, fill: 'none' }));
  cursor.append(arrow, mouse);
  layer.append(ripple, cursor);
  let frame, source, track, width, height, buttons, corner;
  function draw() {
    frame = null;
    const r = replay();
    if (r !== source || width !== video.videoWidth || height !== video.videoHeight) {
      source = r;
      width = video.videoWidth;
      height = video.videoHeight;
      track = cursorTrack(r.actions, width, height, r.gaps, r.pointer);
    }
    const pos = track(r.offset + video.currentTime * 1000, motion.matches);
    layer.hidden = !pos;
    if (pos) {
      const x = pos.x / width, y = pos.y / height;
      cursor.style.left = 100 * x + '%';
      cursor.style.top = 100 * y + '%';
      if (pos.ripple) {
        const { x, y, phase } = pos.ripple;
        ripple.style.left = 100 * x / width + '%';
        ripple.style.top = 100 * y / height + '%';
        const radius = motion.matches ? 18 : 8 + 30 * phase * (2 - phase);
        outline.setAttribute('r', radius);
        ring.setAttribute('r', radius);
        ripple.setAttribute('opacity', 1 - phase * phase);
      } else ripple.setAttribute('opacity', 0);
      // Turn the arrow inward at the edges without reversing the buttons.
      const flipX = x > 0.92, flipY = y > 0.86;
      const next = Number(flipX) + 2 * Number(flipY);
      if (corner !== next) {
        corner = next;
        const scale = (flipX ? -1 : 1) + ' ' + (flipY ? -1 : 1);
        arrow.setAttribute('transform', 'translate(2 2) scale(' + scale + ') translate(-2 -2)');
        mouse.setAttribute('transform', 'translate(' + (flipX ? -54 : 14) + ' ' + (flipY ? -80 : 26) + ')');
      }
      if (buttons !== pos.buttons) {
        buttons = pos.buttons;
        [left, right, wheel].forEach((key, i) => key.setAttribute('fill', buttons & (1 << i) ? '#494949' : 'white'));
      }
    }
    if (!video.paused && !video.ended && !video.error) frame = requestAnimationFrame(draw);
  }
  return visible => {
    if (frame != null) cancelAnimationFrame(frame);
    if (visible) draw();
    else layer.hidden = true;
  };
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
