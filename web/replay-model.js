// The same closed display schema is checked before packaging, publishing and playback.
export const runId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const hash = /^[a-f0-9]{64}$/;
export const maxIndex = 32 * 1024 * 1024;
const count = n => Number.isSafeInteger(n) && n >= 0;
const cost = n => n === null || (Number.isFinite(n) && n >= 0);
const identifier = s => typeof s === 'string' && /^[a-zA-Z0-9_+.-]{1,120}$/.test(s);
const fields = (o, keys) => o && typeof o === 'object' && !Array.isArray(o)
  && Object.keys(o).every(k => keys.includes(k));
function check(ok) { if (!ok) throw new Error('Invalid replay'); }

const numeric = { mouse: ['x', 'y', 'buttons'], keyboard: [], click: ['x', 'y'], move: ['x', 'y'], drag: ['from_x', 'from_y', 'x', 'y'],
  wait: ['ms'], wait_ticks: ['ticks'], save: ['id'], load: ['id'], screenshot: [], key: [], pause: [], resume: [], unknown: [] };
const states = ['done', 'skipped', 'failed', 'stopped', 'error', 'unknown', 'replayed'];
const summaryKeys = ['id', 'game', 'agent', 'version', 'started', 'duration', 'finished', 'size', 'video'];
function validateSummary(r) {
  check(typeof r.id === 'string' && runId.test(r.id) && identifier(r.game) && identifier(r.agent)
    && (r.version === null || identifier(r.version)) && typeof r.started === 'string'
    && new Date(r.started).toISOString() === r.started && count(r.duration) && r.duration > 0
    && typeof r.finished === 'boolean' && count(r.size) && r.size > 0 && typeof r.video === 'string' && hash.test(r.video));
}
export function summary(r, index) {
  return { ...Object.fromEntries(summaryKeys.map(k => [k, r[k]])), index };
}
export function catalog(list) {
  check(Array.isArray(list));
  const seen = new Set();
  for (const row of list) {
    check(fields(row, [...summaryKeys, 'index']) && typeof row.index === 'string' && hash.test(row.index) && !seen.has(row.id));
    validateSummary(row);
    seen.add(row.id);
  }
  return list;
}
export function validateReplay(r) {
  check(fields(r, [...summaryKeys, 'schema', 'offset', 'actions', 'points', 'usage', 'gaps', 'idle']) && r.schema === 1);
  validateSummary(r);
  check(count(r.offset) && r.offset < r.duration);
  for (const list of [r.actions, r.points, r.usage]) {
    check(Array.isArray(list));
    for (const [i, row] of list.entries()) {
      check(count(row.at) && row.at <= r.duration && (!i || list[i - 1].at <= row.at));
      if (list === r.actions) {
        check(typeof row.type === 'string' && Object.hasOwn(numeric, row.type) && row.n === i + 1
          && fields(row, ['at', 'n', 'turn', 'stepMs', 'type', 'state', 'received', 'variant', ...numeric[row.type]])
          && (!('variant' in row) || (row.type === 'click' && ['right', 'middle', 'double', 'long', 'menu'].includes(row.variant)))
          && ('turn' in row) === ('turn' in list[0])
          && (!('turn' in row) || (count(row.turn) && row.turn > 0 && (!i || row.turn >= list[i - 1].turn)
            && (!i || row.turn !== list[i - 1].turn || row.at === list[i - 1].at)))
          && (!('stepMs' in row) || (count(row.stepMs) && row.at + row.stepMs <= (row.received ?? r.duration)))
          && numeric[row.type].every(k => !(k in row) || Number.isFinite(row[k]))
          && (row.state === 'submitted' ? row.received === null : states.includes(row.state)
            && count(row.received) && row.received >= row.at && row.received <= r.duration));
      } else if (list === r.points) {
        check(fields(row, ['at', 'progress', 'actions', 'cost']) && count(row.progress) && row.progress <= (r.finished ? 100 : 99)
          && (!i || list[i - 1].progress < row.progress) && count(row.actions) && row.actions <= r.actions.length && cost(row.cost));
      } else {
        check(fields(row, ['at', 'cost', 'tokens']) && cost(row.cost) && (row.tokens === null
          || Array.isArray(row.tokens) && row.tokens.length === 3 && row.tokens.every(count)));
      }
    }
  }
  for (const ranges of [r.gaps, r.idle]) check(Array.isArray(ranges) && ranges.every(g => Array.isArray(g) && g.length === 2
    && g.every(count) && g[0] < g[1] && g[1] <= r.duration));
  return r;
}

export function through(list, time) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].at <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function position(r, time) {
  const count = through(r.actions, time);
  let first = Math.max(0, count - 80);
  if (first && r.actions[first].turn != null) {
    while (first < count && r.actions[first].turn === r.actions[first - 1].turn) first++;
  }
  const recent = r.actions.slice(first, count).reverse()
    .map(row => row.received > time ? { ...row, state: 'submitted' } : row);
  return { count, recent, progress: r.points[through(r.points, time) - 1]?.progress,
    cost: r.usage[through(r.usage, time) - 1]?.cost };
}

export const replayBase = 'https://scummbench-replays.tsilva.eu/replays/';
async function get(name, request) {
  const response = await request(replayBase + name,
    { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000) });
  check(response.ok && Number(response.headers.get('content-length')) <= maxIndex);
  const bytes = await response.arrayBuffer();
  check(bytes.byteLength <= maxIndex);
  return bytes;
}
export async function publishedReplays(request = fetch) {
  return catalog(JSON.parse(new TextDecoder().decode(await get('catalog.json', request))));
}
export const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
export async function parseIndex(bytes, expected) {
  check(bytes.byteLength <= maxIndex && hex(await crypto.subtle.digest('SHA-256', bytes)) === expected);
  return validateReplay(JSON.parse(new TextDecoder().decode(bytes)));
}
export async function openPublished(item, request = fetch) {
  catalog([item]);
  const replay = await parseIndex(await get(item.index + '.json', request), item.index);
  check(summaryKeys.every(key => replay[key] === item[key]));
  return { replay, src: replayBase + replay.video + '.mp4' };
}
