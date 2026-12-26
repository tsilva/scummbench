import { clock, element } from './watch.js';

const palette = ['#89e369', '#76bfff', '#ffca65', '#e7a5fa', '#5ad9ce', '#ff967b'];
const label = row => row.agent + ' · #' + row.id.slice(0, 8);
const svg = (tag, attrs, value) => {
  const item = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, val] of Object.entries(attrs)) item.setAttribute(key, val);
  if (value != null) item.textContent = value;
  return item;
};

function comparable(row) {
  return row.points?.length && (row.progressState === 'current' || row.progressState === 'recomputed');
}

export function comparisons(rows) {
  const measured = rows.filter(comparable);
  const timed = measured.every(r => r.times?.length === r.points.length && Number.isFinite(r.duration));
  const series = measured.map(row => {
    const points = row.points.map(({ tick, progress }, i) => ({ x: timed ? row.times[i] : tick, progress }));
    return { row, points, end: timed ? row.duration : points.at(-1).x };
  });
  return { timed, series };
}

export function comparison(section) {
  const container = element('div', 'run-compare'), head = element('div', 'compare-head');
  const title = element('h2', '', 'Run comparison'), tabs = element('div', 'compare-options');
  const legend = element('div', 'compare-legend'), plot = element('div', 'compare-plot');
  const tip = element('div', 'tooltip');
  tip.hidden = true;
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Compare runs by');
  head.append(title, tabs);
  container.append(head, legend, plot);
  let rows = [], metric, selected;
  for (const [key, name] of [['progress', 'Progress'], ['actions', 'Actions'], ['decisions', 'Turns']]) {
    const button = element('button', '', name);
    button.value = key;
    button.onclick = () => { metric = key; selected = null; draw(); };
    tabs.append(button);
  }

  function draw() {
    if (!rows.length || !plot.clientWidth) return;
    tip.hidden = true;
    legend.replaceChildren();
    plot.replaceChildren();
    const { timed, series } = comparisons(rows);
    const mode = metric ?? (series.length ? 'progress' : 'actions');
    for (const button of tabs.children) button.setAttribute('aria-pressed', button.value === mode);
    legend.hidden = mode !== 'progress';
    if (mode !== 'progress') {
      const max = Math.max(1, ...rows.map(row => row[mode] ?? 0));
      for (const row of rows) {
        const bar = element('div', 'compare-bar'), track = element('div', 'compare-track');
        const fill = element('div', '');
        fill.style.backgroundColor = row.color;
        fill.style.width = (row[mode] ?? 0) * 100 / max + '%';
        track.append(fill);
        bar.append(element('span', '', label(row)), track, element('b', '', row[mode]?.toLocaleString() ?? 'Unknown'));
        plot.append(bar);
      }
      return;
    }
    for (const row of rows) {
      const pct = comparable(row) ? row.points.at(-1).progress : null;
      const button = element('button', 'charted', label(row));
      button.style.setProperty('--dot', row.color);
      button.append(element('span', '', pct == null ? (row.points ? 'Excluded' : 'No progress data') : pct + '%'));
      button.disabled = pct == null || series.length === 1;
      if (pct == null) button.classList.add('unmeasured');
      if (!button.disabled) {
        button.setAttribute('aria-pressed', String(row.id === selected));
        button.onclick = () => {
          selected = selected === row.id ? null : row.id;
          draw();
          legend.children[rows.indexOf(row)].focus({ preventScroll: true });
        };
      }
      legend.append(button);
    }
    if (!series.length) return;
    const w = plot.clientWidth, compact = w < 600, h = compact ? 214 : 248;
    const left = compact ? 39 : 52, right = w - (compact ? 21 : 36), bottom = h - 36;
    const max = Math.max(1, ...series.map(s => s.end));
    const format = v => timed ? clock(v) : v.toLocaleString();
    const divisions = Math.max(2, Math.min(8, Math.floor((right - left) / 95)));
    const step = (timed ? [1000, 5000, 10000, 30000, 60000, 120000, 300000, 600000, 900000, 1200000, 1800000, 3600000, 7200000, 10800000]
      : [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 25000, 50000, 100000])
      .find(v => v >= max / divisions) ?? max;
    const extent = Math.ceil(max / step) * step;
    const x = n => left + n / extent * (right - left);
    const y = n => bottom - n / 100 * (bottom - 14);
    const chart = svg('svg', { width: w, height: h, role: 'img', 'aria-label': 'Milestone progress by ' + (timed ? 'game time' : 'engine tick') });
    plot.append(chart, tip);
    for (const n of [0, 25, 50, 75, 100]) {
      chart.append(svg('line', { x1: left, x2: right, y1: y(n), y2: y(n), stroke: '#383d37', 'stroke-dasharray': n ? '3 4' : 'none' }),
        svg('text', { x: left - 10, y: y(n) + 4, 'text-anchor': 'end' }, n + '%'));
    }
    for (let n = 0; n <= extent; n += step) {
      const value = timed && step >= 60000 ? clock(n).slice(0, 5) : format(n);
      chart.append(svg('text', { x: x(n), y: bottom + 24, 'text-anchor': 'middle' }, value));
    }
    const caption = element('span', 'compare-caption', timed ? (step >= 60000 ? 'Game time (hh:mm)' : 'Game time (hh:mm:ss)') : 'Engine ticks');
    plot.append(caption);
    for (const { row, points, end } of series.slice().reverse()) {
      if (selected && row.id !== selected) continue;
      const { color } = row;
      const path = points.map(({ x: at, progress }, i) => (i ? 'H' + x(at) + 'V' : 'M' + x(at) + ' ') + y(progress)).join('') + 'H' + x(end);
      if (series.length === 1 || selected) {
        const fade = svg('linearGradient', { id: 'compare-fill', x2: 0, y2: 1 });
        fade.append(svg('stop', { offset: 0, 'stop-color': color, 'stop-opacity': .14 }),
          svg('stop', { offset: 1, 'stop-color': color, 'stop-opacity': .01 }));
        chart.append(fade, svg('path', { d: path + 'V' + bottom + 'H' + x(points[0].x) + 'Z', fill: 'url(#compare-fill)' }));
      }
      chart.append(svg('path', { d: path, fill: 'none', stroke: color, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }));
      for (const point of points) {
        const cx = x(point.x), cy = y(point.progress);
        chart.append(svg('circle', { cx, cy, r: 3.5, fill: color, stroke: '#111', 'stroke-width': 1.3 }));
      }
    }
    const cursor = svg('line', { y1: 10, y2: bottom, stroke: '#b6c0ad', 'stroke-dasharray': '4 3', visibility: 'hidden' });
    chart.append(cursor);
    chart.onpointermove = event => {
      const px = Math.max(left, Math.min(right, event.clientX - chart.getBoundingClientRect().left));
      const time = Math.round((px - left) * extent / (right - left));
      const lines = [timed ? clock(time) : 'Tick ' + format(time)];
      for (const { row, points, end } of series) {
        if (selected && row.id !== selected) continue;
        const point = points.findLast(p => p.x <= time);
        if (point && time <= end) lines.push(label(row) + '   ' + point.progress + '%');
      }
      tip.hidden = lines.length === 1;
      cursor.setAttribute('visibility', tip.hidden ? 'hidden' : 'visible');
      cursor.setAttribute('x1', px);
      cursor.setAttribute('x2', px);
      tip.textContent = lines.join('\n');
      tip.style.top = '18px';
      tip.style.left = Math.max(0, px + 16 + tip.offsetWidth > w ? px - 16 - tip.offsetWidth : px + 16) + 'px';
    };
    chart.onpointerleave = () => { tip.hidden = true; cursor.setAttribute('visibility', 'hidden'); };
  }
  let width;
  new ResizeObserver(() => {
    if (width !== plot.clientWidth) { width = plot.clientWidth; draw(); }
  }).observe(plot);
  return entries => {
    if (!entries.length) return entries;
    if (!container.isConnected) {
      section.prepend(container);
      section.querySelector('p').textContent = 'Local, unscored attempts';
      document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: './comparison.css' }));
    }
    rows = entries.map((row, i) => ({ ...row, color: palette[i % palette.length] }));
    if (!rows.some(row => row.id === selected && comparable(row))) selected = null;
    draw();
    return rows;
  };
}
