import { openPublished } from './replay-model.js';
import { actionsToFinish, stepVertices } from './results-model.js';

const clamp = (value, low, high) => Math.max(low, Math.min(value, high));

// A recording may arrive before its benchmark result. Match by ID within
// the game, retaining the original benchmark evidence when both exist.
export function gameAttempts(game, recordings = []) {
  const available = new Map(recordings.filter(row => row.game === game.id).map(row => [row.id, row]));
  const attempts = game.benchmarks.flatMap(version => version.runs.map(run => {
    const recording = available.get(run.id);
    available.delete(run.id);
    return { run, version, recording, timestamp: run.finished_at ?? run.started_at ?? recording?.started ?? run.date };
  }));
  for (const recording of available.values()) attempts.push({ recording, timestamp: recording.started });
  return attempts.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

export function fullGameAttempts(games) {
  return games.flatMap(game => game.benchmarks.flatMap(version =>
    version.runs.filter(run => run.category === 'full-game').map(run => ({ game, version, run }))))
    .sort((a, b) => Number(!!b.run.live) - Number(!!a.run.live)
      || (b.run.finished_at ?? b.run.started_at ?? b.run.date).localeCompare(a.run.finished_at ?? a.run.started_at ?? a.run.date));
}

// Follow the attempt across its first native sample (when the map revision
// becomes known) and final verification, even if its version ID changes.
export function followAttempt(attempts, selectedId, followNew, gameId) {
  const selected = selectedId && attempts.find(item => item.run.id === selectedId);
  const playing = followNew && attempts.find(item => item.run.live && (!gameId || item.game.id === gameId));
  return playing || selected || undefined;
}

const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 3, maximumFractionDigits: 3,
});
export const usd = value => Number.isFinite(value) && value >= 0 ? dollars.format(value) : 'Unknown';
export function runSuffix(label, runId) {
  const id = runId.replace(/^archive-/, '').slice(0, 8);
  return label.includes(id) ? '' : ' #' + id;
}
export function tokenLabel(n) {
  if (!Number.isSafeInteger(n) || n < 0) return 'Unknown';
  if (n < 1000) return String(n);
  const thousands = Math.round(n / 100) / 10;
  return thousands < 1000 ? thousands + 'k' : Math.round(n / 100000) / 10 + 'M';
}

export function tableCost(value) {
  if (Number.isFinite(value) && value > 0 && value < 0.0005) return '<$0.001';
  return usd(value).replace(/\.?0+$/, '');
}

export const metrics = {
  actions: { field: 'actions' },
  tokens: { field: 'tokens' },
  cost: { field: 'api_equivalent_usd' },
  perToken: { field: 'tokens', scale: 1000, unit: 'pp / 1K tokens' },
  perDollar: { field: 'api_equivalent_usd', scale: 1, unit: 'pp / $1' },
};

function aligned(run, field) {
  const valid = n => (field === 'tokens' ? Number.isSafeInteger(n) : Number.isFinite(n)) && n >= 0;
  return valid(run[field]) && run.points.every((p, i) => valid(p[field]) && p[field] <= run[field]
    && p[field] >= (run.points[i - 1]?.[field] ?? 0));
}
export const hasCost = run => aligned(run, 'api_equivalent_usd');
const endValue = (run, field) => field === 'actions' ? actionsToFinish(run) ?? run.actions : run[field];

// One benchmark version per comparison. Never assign ranks to playing runs.
export function compareRuns(runs, metric) {
  const { field, scale } = metrics[metric];
  const eligible = runs.filter(r => r.points.length && aligned(r, field)
    && (!scale || (r[field] > 0 && !r.points.some(p => p[field] === 0 && p.progress > 0))));
  const live = eligible.filter(r => r.live);
  const top = eligible.filter(r => !r.live).sort((a, b) =>
    b.points.at(-1).progress - a.points.at(-1).progress || endValue(a, field) - endValue(b, field)).slice(0, 3);
  return [...live, ...top].map((run, i) => {
    const rank = i - live.length + 1;
    const color = run.live ? (i ? 'hsl(' + (105 + i * 41) % 360 + ' 68% 68%)' : '#86df68')
      : ['#6abaff', '#ffbf62', '#c29aff'][rank - 1];
    const badge = run.live ? 'LIVE' : run.unverified ? 'Replay' : '#' + rank;
    return { run, end: endValue(run, field), color, badge };
  });
}

// Read right-continuous milestone steps. Costs and tokens can continue to
// accumulate after the last increase. A zero denominator has no efficiency.
export function reading({ run, end }, at, { field, scale }) {
  if (at == null || at > end || (scale && !at)) return;
  const point = run.points.findLast(p => p[field] <= at);
  if (!point) return;
  const value = scale ? point.progress * scale / at : point.progress;
  if (Number.isFinite(value)) return { progress: point.progress, value };
}

// "live" is derived in the browser. Keep the published catalog schema closed.
export async function publishedSeries({ live, ...entry }, request) {
  const { replay } = await openPublished(entry, request);
  return { ...replaySeries(replay), live };
}

export function replaySeries(replay) {
  const { id, agent, started, stream, usage, finished } = replay;
  const actions = (stream?.base ?? 0) + replay.actions.length;
  // Older rolling indexes omit earlier deltas. Only accept a rolled
  // window with an explicit zero baseline from the start of the game.
  const first = usage[0];
  const baseline = first?.at === 0 && first.cost === 0 && first.tokens?.every(n => n === 0);
  let parts = (stream?.start && !baseline) || !usage.some(row => row.tokens) ? null : [0, 0, 0];
  let index = 0;
  function tokensAt(at, cost) {
    while (index < usage.length && usage[index].at <= at) {
      // A new decision may arrive at the same frozen tick as a milestone.
      const row = usage[index];
      if (row.at === at && cost != null && row.cost > cost) break;
      index++;
      // A sealed replay can end with a cost-only summary.
      if (finished && index === usage.length && row.at === replay.duration && row.tokens === null && row.cost != null) break;
      if (!parts || !row.tokens || row.tokens[1] > row.tokens[0]) parts = null;
      else for (let i = 0; i < 3; i++) parts[i] += row.tokens[i];
    }
    return parts ? parts[0] + parts[2] : null;
  }
  const points = replay.points.map(p => ({ actions: p.actions, progress: p.progress,
    tokens: tokensAt(p.at, p.cost), api_equivalent_usd: p.cost }));
  const tokens = tokensAt(replay.duration);
  return { id, label: agent, date: started.slice(0, 10), actions, points, tokens, token_breakdown: parts,
    api_equivalent_usd: usage.at(-1)?.cost ?? null, unverified: true };
}

// Share a budget grid across runs. Keep milestones and endpoints exact,
// even for a fractional dollar or a run shorter than one interval.
export function budgetGrid(series, metric) {
  const { field, scale } = metric;
  const positions = new Set(series.flatMap(({ run, end }) => [...run.points.map(p => p[field]), end]));
  if (scale) {
    positions.delete(0);
    const max = Math.max(...series.map(s => s.end), 0);
    const interval = Math.max(scale, Math.ceil(max / (500 * scale)) * scale);
    for (let i = 1; i * interval < max; i++) positions.add(i * interval);
  }
  return [...positions].sort((a, b) => a - b).filter(n => series.some(s => reading(s, n, metric)));
}

export function chartGeometry(width, height, runs, metric = 'actions') {
  const { field, scale } = metrics[metric];
  const mobile = width < 600;
  const plot = { left: scale ? 66 : 56, right: width - 28, top: 20, bottom: height - 48 };
  const maximum = Math.max(...runs.map(run => endValue(run, field))) || 1;
  const rough = maximum / 4, magnitude = 10 ** Math.floor(Math.log10(rough));
  const unit = scale && maximum >= scale * 4 ? Math.ceil(rough / scale) * scale : Math.max(field === 'api_equivalent_usd' ? 1e-12 : 1,
    [1, 2, 2.5, 5, 10].find(step => step * magnitude >= rough) * magnitude);
  const xMax = Math.max(unit, Math.ceil(maximum / unit) * unit);
  let yMax = 100;
  if (scale) {
    let peak = 0;
    for (const run of runs) for (const p of run.points) {
      if (p[field] > 0) peak = Math.max(peak, p.progress * scale / p[field]);
    }
    const step = 10 ** Math.floor(Math.log10((peak || 1) / 4));
    yMax = 4 * step * Math.ceil((peak || 1) / (4 * step));
  }
  const x = n => plot.left + n / xMax * (plot.right - plot.left);
  const y = n => plot.bottom - n / yMax * (plot.bottom - plot.top);
  return { mobile, plot, xMax, unit, yMax, x, y };
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 });
const formatRate = n => n && n < 0.01 ? n.toPrecision(2) : n.toFixed(2);
const element = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });

export class ProgressChart {
  constructor({ canvas, tooltip, onSelect }) {
    this.canvas = canvas;
    this.tooltip = tooltip;
    this.onSelect = onSelect;
    this.series = [];
    new ResizeObserver(() => this.draw()).observe(canvas.parentElement);
    canvas.addEventListener('pointermove', event => this.pointer(event));
    canvas.addEventListener('pointerleave', () => this.highlight(null));
    canvas.addEventListener('pointercancel', () => this.highlight(null));
    canvas.addEventListener('click', () => { if (this.active) this.onSelect(this.active.run); });
    canvas.addEventListener('keydown', event => {
      if (event.key === 'Escape') this.highlight(null);
      if (!this.geometry || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const direction = event.key === 'ArrowLeft' ? -1 : 1;
      const positions = this.positions;
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? positions.length - 1
        : clamp(positions.indexOf(this.at) + direction, 0, positions.length - 1);
      this.inspect(positions[index]);
    });
    canvas.addEventListener('blur', () => this.highlight(null));
  }

  update(series, metric) {
    this.series = series;
    this.mode = metric;
    this.metric = metrics[metric];
    const { field, scale } = this.metric;
    this.positions = budgetGrid(series, this.metric);
    for (const s of series) {
      // Only efficiency uses connected samples. Raw progress is a step plot.
      s.vertices = scale ? this.positions.flatMap(at => {
        const sample = reading(s, at, this.metric);
        return sample ? [{ actions: at, progress: sample.value }] : [];
      }) : stepVertices({ actions: s.end, points: s.run.points.map(p => ({ actions: p[field], progress: p.progress })) });
    }
    this.geometry = null;
    this.highlight(null);
  }

  highlight(series) {
    this.active = series;
    this.at = null;
    this.tooltip.hidden = true;
    this.draw();
  }

  draw() {
    const { width, height } = this.canvas.getBoundingClientRect();
    if (!width || !height || !this.series.length) return;
    const ratio = window.devicePixelRatio || 1;
    const ctx = this.canvas.getContext('2d');
    const w = Math.round(width * ratio), h = Math.round(height * ratio);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const { field } = this.metric;
    const { mobile, plot, xMax, unit, yMax, x, y } = this.geometry =
      chartGeometry(width, height, this.series.map(s => s.run), this.mode);
    ctx.font = (mobile ? 12 : 13) + 'px ' + getComputedStyle(this.canvas).fontFamily;
    ctx.lineWidth = 1; ctx.strokeStyle = '#333631'; ctx.fillStyle = '#aaafa9';
    ctx.textBaseline = 'middle'; ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
      const n = i * yMax / 4, top = y(n);
      ctx.beginPath(); ctx.moveTo(plot.left, top); ctx.lineTo(plot.right, top); ctx.stroke();
      ctx.fillText((this.metric.scale ? compact.format(n) + ' pp' : n + '%'), plot.left - 14, top, plot.left - 14);
    }
    ctx.textAlign = 'center';
    for (let i = 0; i <= Math.round(xMax / unit); i++) {
      const n = i * unit;
      const tick = field === 'api_equivalent_usd' ? (n && unit < .001 ? '$' + n.toExponential(1) : usd(n))
        : compact.format(n);
      ctx.fillText(tick, x(n), plot.bottom + 22, Math.min(54, (plot.right - plot.left) * unit / xMax - 3));
    }
    const circle = (left, top, radius, color) => {
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(left, top, radius, 0, Math.PI * 2); ctx.fill();
    };
    for (const series of this.series.slice().reverse()) {
      const { run, color, end } = series;
      ctx.globalAlpha = this.at == null && this.active && this.active !== series ? .23 : 1;
      ctx.strokeStyle = color; ctx.lineWidth = 2.5;
      ctx.beginPath();
      for (const p of series.vertices) ctx.lineTo(x(p.actions), y(p.progress));
      ctx.stroke();
      const top = y(reading(series, end, this.metric).value);
      if (run.live) {
        ctx.save(); ctx.globalAlpha *= .2;
        circle(x(end), top, 11, color);
        ctx.restore();
      }
      circle(x(end), top, 5, color);
      series.row?.classList.toggle('picked', series === this.active);
    }
    ctx.globalAlpha = 1;
    if (this.at == null) return;
    const left = x(this.at);
    ctx.strokeStyle = '#b3b7ae'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(left, plot.top); ctx.lineTo(left, plot.bottom); ctx.stroke();
    ctx.setLineDash([]);
    for (const series of this.series) {
      const sample = reading(series, this.at, this.metric);
      if (!sample) continue;
      circle(left, y(sample.value), 5.5, series.color);
      ctx.lineWidth = 2; ctx.strokeStyle = '#111'; ctx.stroke();
    }
    const tip = this.tooltip, offset = left + 20;
    tip.style.left = clamp(offset + tip.offsetWidth <= width ? offset : left - 20 - tip.offsetWidth, 0, width - tip.offsetWidth) + 'px';
    tip.style.top = Math.max(0, (plot.top + plot.bottom - tip.offsetHeight) / 2) + 'px';
  }

  pointer(event) {
    if (!this.geometry) return;
    const bounds = this.canvas.getBoundingClientRect();
    const px = event.clientX - bounds.left, py = event.clientY - bounds.top;
    const { plot, xMax, x, y } = this.geometry;
    if (px < plot.left || px > plot.right || py < plot.top || py > plot.bottom) {
      this.highlight(null); return;
    }
    const raw = (px - plot.left) * xMax / (plot.right - plot.left);
    let at = this.metric.field === 'api_equivalent_usd' ? raw : Math.round(raw);
    let distance = this.metric.scale ? Infinity : 4;
    if (this.metric.scale && (px < x(this.positions[0]) - 6 || px > x(this.positions.at(-1)) + 6)) {
      this.highlight(null); return;
    }
    for (const n of this.positions) {
      const d = Math.abs(x(n) - px);
      if (d < distance) { at = n; distance = d; }
    }
    let nearest, gap = 12;
    for (const s of this.series) {
      const sample = reading(s, at, this.metric);
      if (!sample) continue;
      const d = Math.abs(y(sample.value) - py);
      if (d < gap) { nearest = s; gap = d; }
    }
    this.inspect(at, nearest);
  }

  inspect(at, active) {
    if (at === this.at && this.active === active) return;
    this.active = active;
    this.at = at;
    const { field, unit } = this.metric;
    const title = field === 'api_equivalent_usd' ? usd(at) + ' spent' : at.toLocaleString('en-US') + ' ' + field;
    const table = document.createElement('table');
    const header = table.createTHead().insertRow();
    header.append(element('th', 'Agent'), element('th', 'Progress'));
    if (unit) header.append(element('th', unit));
    const body = table.createTBody();
    for (const series of this.series) {
      const sample = reading(series, at, this.metric);
      if (!sample) continue;
      const row = body.insertRow(), name = row.insertCell();
      row.style.setProperty('--dot', series.color);
      name.className = 'charted';
      name.append(series.run.label, element('small', series.badge));
      row.insertCell().textContent = sample.progress + '%';
      if (unit) row.insertCell().textContent = formatRate(sample.value);
    }
    if (!body.rows.length) { this.highlight(null); return; }
    this.tooltip.replaceChildren(element('strong', title), table);
    this.tooltip.hidden = false;
    this.draw();
  }
}
