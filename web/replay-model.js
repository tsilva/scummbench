// The same closed display schema is checked before packaging, publishing and playback.
export const runId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const hash = /^[a-f0-9]{64}$/;
export const maxIndex = 32 * 1024 * 1024;
export const historyParts = 8;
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
  return { ...Object.fromEntries(summaryKeys.map(k => [k, r[k]])), index,
    ...(r.stream && { updated: r.stream.updated }) };
}
export function catalog(list) {
  check(Array.isArray(list));
  const seen = new Set();
  for (const row of list) {
    check(fields(row, [...summaryKeys, 'index', 'updated']) && typeof row.index === 'string' && hash.test(row.index) && !seen.has(row.id));
    validateSummary(row);
    check(!('updated' in row) || count(row.updated));
    seen.add(row.id);
  }
  return list;
}
export function validateReplay(r) { return validateTimeline(r, 0); }
function validateTimeline(r, base) {
  check(fields(r, [...summaryKeys, 'schema', 'offset', 'actions', 'points', 'usage', 'gaps', 'idle', 'pointer']) && r.schema === 1);
  validateSummary(r);
  check(count(r.offset) && r.offset < r.duration);
  if ('pointer' in r) {
    check(Array.isArray(r.pointer));
    let last = r.offset;
    for (const event of r.pointer) {
      check(fields(event, ['at', 'x', 'y', 'buttons']) && count(event.at) && event.at >= last && event.at < r.duration
        && count(event.x) && event.x <= 32767 && count(event.y) && event.y <= 32767
        && count(event.buttons) && event.buttons <= 7);
      last = event.at;
    }
  }
  for (const list of [r.actions, r.points, r.usage]) {
    check(Array.isArray(list));
    for (const [i, row] of list.entries()) {
      check(count(row.at) && row.at <= r.duration && (!i || list[i - 1].at <= row.at));
      if (list === r.actions) {
        check(typeof row.type === 'string' && Object.hasOwn(numeric, row.type) && row.n === base + i + 1
          && fields(row, ['at', 'n', 'turn', 'stepMs', 'type', 'state', 'received', 'variant', 'button', ...numeric[row.type]])
          && (!('variant' in row) || (row.type === 'click' && ['right', 'middle', 'double', 'long', 'menu'].includes(row.variant)))
          && (!('button' in row) || (row.type === 'drag' && ['left', 'right', 'middle'].includes(row.button))
            || (row.type === 'click' && row.variant === 'menu' && ['left', 'right'].includes(row.button))
            || (row.type === 'click' && ['double', 'long'].includes(row.variant) && ['right', 'middle'].includes(row.button)))
          && ('turn' in row) === ('turn' in list[0])
          && (!('turn' in row) || (count(row.turn) && row.turn > 0 && (!i || row.turn >= list[i - 1].turn)
            && (!i || row.turn !== list[i - 1].turn || row.at === list[i - 1].at)))
          && (!('stepMs' in row) || (count(row.stepMs) && row.at + row.stepMs <= (row.received ?? r.duration)))
          && numeric[row.type].every(k => !(k in row) || Number.isFinite(row[k]))
          && (row.state === 'submitted' ? row.received === null : states.includes(row.state)
            && count(row.received) && row.received >= row.at && row.received <= r.duration));
      } else if (list === r.points) {
        check(fields(row, ['at', 'progress', 'actions', 'cost']) && count(row.progress) && row.progress <= (r.finished ? 100 : 99)
          && (!i || list[i - 1].progress < row.progress) && count(row.actions) && row.actions <= base + r.actions.length && cost(row.cost));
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

// Live indexes cover the current and preceding 12-second keyframe groups.
// A sealed index references the entire run, including its short last segment.
export function validateStream(r) {
  const { stream: s, ...timeline } = r;
  check(fields(s, ['start', 'chunks', 'previous', 'updated', 'base', 'clock', 'history']) && count(s.updated)
    && count(s.base) && count(s.start) && s.start % 4 === 0 && Array.isArray(s.chunks)
    && s.chunks.length > 0 && s.chunks.every(h => typeof h === 'string' && hash.test(h))
    && (s.previous === null || typeof s.previous === 'string' && hash.test(s.previous)));
  validateTimeline(timeline, s.base);
  const length = r.duration - r.offset;
  check(s.clock === 'game' ? r.offset === 0 && s.updated >= Date.parse(r.started)
    : !('clock' in s) && s.updated === Date.parse(r.started) + r.duration);
  check(length % 125 === 0 && Math.ceil(length / 3000) === s.start + s.chunks.length
    && (r.finished ? !s.start && !s.base : length % 3000 === 0 && s.chunks.length <= historyParts));
  if ('history' in s) {
    const parts = length / 3000;
    check(!r.finished && Array.isArray(s.history) && s.history.length === Math.floor((parts - 1) / historyParts)
      && s.history.every(h => typeof h === 'string' && hash.test(h))
      && s.start === Math.max(0, Math.floor((parts - 1) / 4) * 4 - 4));
  }
  return r;
}
export function broadcasting(row, now = Date.now()) {
  return !row.finished && Math.abs(now - row.updated) < 20000;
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
  return { count: count + (r.stream?.base ?? 0), recent, progress: r.points[through(r.points, time) - 1]?.progress,
    cost: r.usage[through(r.usage, time) - 1]?.cost };
}

export const replayBase = 'https://scummbench-replays.tsilva.eu/replays/';
// The full SHA-256 filename is the cache token. Live playback, seeking and
// replay must all use exactly the same URL. Only the catalog changes in place.
async function get(name, request, { signal, reload = false } = {}) {
  const timeout = AbortSignal.timeout(15000);
  const response = await request(replayBase + name, {
    credentials: 'omit', redirect: 'error',
    cache: name === 'catalog.json' ? 'no-store' : reload ? 'reload' : 'force-cache',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  check(response.ok && Number(response.headers.get('content-length')) <= maxIndex);
  const bytes = await response.arrayBuffer();
  check(bytes.byteLength <= maxIndex);
  return bytes;
}
export async function publishedReplays(request = fetch) {
  return catalog(JSON.parse(new TextDecoder().decode(await get('catalog.json', request))));
}
export const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
export async function mediaPart(hashValue, request = fetch, options) {
  check(typeof hashValue === 'string' && hash.test(hashValue));
  const bytes = await get(hashValue + '.mp4', request, options);
  check(hex(await crypto.subtle.digest('SHA-256', bytes)) === hashValue);
  return bytes;
}
export async function parseIndex(bytes, expected, streamed = false) {
  check(bytes.byteLength <= maxIndex && hex(await crypto.subtle.digest('SHA-256', bytes)) === expected);
  return (streamed ? validateStream : validateReplay)(JSON.parse(new TextDecoder().decode(bytes)));
}
export async function streamIndex(token, request = fetch, options) {
  check(typeof token === 'string' && hash.test(token));
  return parseIndex(await get(token + '.json', request, options), token, true);
}
export async function openPublished(item, request = fetch) {
  catalog([item]);
  const replay = await parseIndex(await get(item.index + '.json', request), item.index, item.updated != null);
  check(item.updated === replay.stream?.updated);
  check(summaryKeys.every(key => replay[key] === item[key]));
  return { replay, src: replay.stream ? null : replayBase + replay.video + '.mp4' };
}
