import { createServer, get } from 'node:http';
import { mkdir, rmdir, lstat, unlink } from 'node:fs/promises';
import { once } from 'node:events';

// Only the run process sees ScummWEB's viewer capability. The local dashboard
// can ask a running attempt for two fixed resources, never a URL from disk.
const windows = process.platform === 'win32';
const folder = id => '/tmp/scummbench-' + process.getuid() + '-' + id;
const socket = id => windows ? '\\\\.\\pipe\\scummbench-' + id : folder(id) + '/live.sock';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const jpeg = 'image/jpeg', png = 'image/png', json = 'application/json';

function read(options, type, timeout) {
  return new Promise((resolve, reject) => {
    const request = get({ ...options, agent: false, signal: AbortSignal.timeout(timeout) }, async response => {
      try {
        if (response.statusCode !== 200 || response.headers['content-type']?.split(';')[0] !== type) {
          throw new Error('Unavailable');
        }
        let length = 0;
        const chunks = [];
        for await (const chunk of response) {
          length += chunk.length;
          if (length > (type === json ? 131072 : type === png ? 4194304 : 2097152)) throw new Error('Oversized');
          chunks.push(chunk);
        }
        const data = Buffer.concat(chunks);
        if (type === jpeg && (data.readUInt16BE() !== 0xffd8 || data.readUInt16BE(length - 2) !== 0xffd9)) {
          throw new Error('Invalid frame');
        }
        if (type === png && data.toString('hex', 0, 8) !== '89504e470d0a1a0a') throw new Error('Invalid PNG');
        resolve(data);
      } catch (error) { response.destroy(); reject(error); }
    });
    request.on('error', reject);
  });
}

async function currentFrame({ port, prefix, session, game }, sample) {
  const request = (route, type) => read({ hostname: '127.0.0.1', port, path: prefix + route }, type, 750);
  const status = JSON.parse(await request('status', json));
  const frame = status.frame;
  if (status.phase !== 'ready' || status.game !== game || status.sessionId !== session
    || frame?.sessionId !== session || frame.game !== game || frame.phase !== 'ready'
    || !/^[A-Za-z0-9_-]{1,128}$/.test(frame.id ?? '') || !(Math.abs(Date.now() - Date.parse(frame.timestamp)) < 5000)) {
    throw new Error('No current frame');
  }
  const image = await request('frame/' + frame.id, jpeg);
  if (sample && frame.actionId && Number.isInteger(frame.step) && Array.isArray(status.recentActions)) {
    const action = status.recentActions.find(item => item?.actionId === frame.actionId);
    if (action) sample(action.requestId, frame.step, frame.timestamp);
  }
  return image;
}

export function spectator({ run_id: id, game, headlessFrame, reclaim }, actions, recorder, sample) {
  let viewer, pending, owned = false, stopped = false;
  function readFrame() {
    pending ??= currentFrame(viewer, sample).finally(() => { pending = undefined; });
    return pending;
  }
  const server = createServer(async (req, res) => {
    if (stopped || req.method !== 'GET') return res.writeHead(405).end();
    if (req.url === '/actions') return res.writeHead(200, { 'Content-Type': json }).end(JSON.stringify(actions));
    if (req.url !== '/frame') return res.writeHead(404).end();
    if (headlessFrame) {
      const frame = headlessFrame();
      if (!frame) return res.writeHead(503).end();
      return res.writeHead(200, { 'Content-Type': png }).end(frame);
    }
    if (!viewer) return res.writeHead(404).end();
    try {
      const bytes = await readFrame();
      if (!stopped) res.writeHead(200, { 'Content-Type': jpeg }).end(bytes);
    } catch { res.writeHead(503).end(); }
  });
  server.maxConnections = 8;
  server.on('error', () => {}); // Spectating is optional, including on unsupported hosts.
  const ready = (async () => {
    if (!uuid.test(id)) return;
    if (!windows) {
      if (reclaim) {
        // Only called after exclusive ownership of a dead run is acquired.
        const stat = await lstat(folder(id)).catch(() => null);
        if (stat?.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077)) {
          if ((await lstat(socket(id)).catch(() => null))?.isSocket()) await unlink(socket(id));
          await rmdir(folder(id));
        }
      }
      await mkdir(folder(id), { mode: 0o700 });
      owned = true;
    }
    server.listen(socket(id));
    server.unref();
    await once(server, 'listening');
  })().catch(() => {});
  return {
    setViewer(status, session) {
      const match = /^http:\/\/127\.0\.0\.1:(\d{4,5})(\/[a-f0-9]{48}\/)$/.exec(status?.viewerUrl);
      if (match && +match[1] >= 1024 && +match[1] <= 65535 && session
        && status.sessionId === session && status.game === game) {
        viewer = { port: +match[1], prefix: match[2], session, game };
        recorder?.start(readFrame);
      }
    },
    async stop() {
      stopped = true;
      await ready;
      if (server.listening) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      if (owned) await rmdir(folder(id)).catch(() => {});
    },
  };
}

export async function spectatorResource(id, resource, headless = false) {
  if (!uuid.test(id) || !['frame', 'actions'].includes(resource)) throw new Error('Invalid request');
  if (!windows) {
    const stat = await lstat(folder(id));
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Invalid owner');
  }
  const type = resource === 'frame' ? (headless ? png : jpeg) : json;
  const data = await read({ socketPath: socket(id), path: '/' + resource }, type, 1800);
  return { type, data };
}

// Only fixed display labels cross the spectator and replay boundary.
export function mouseDetails(item, menuButton) {
  if (item?.type === 'drag') {
    if (item.button == null) return { button: 'left' };
    return ['left', 'right', 'middle'].includes(item.button) ? { button: item.button } : {};
  }
  if (item?.type !== 'click') return {};
  // The engine chooses the menu button by edition.
  if (item.mode === 'menu') return { variant: 'menu',
    ...(['left', 'right'].includes(menuButton) && { button: menuButton }) };
  const button = ['right', 'middle'].includes(item.mode) ? item.mode
    : ['right', 'middle'].includes(item.button) ? item.button : null;
  const variant = item.mode === 'double' || item.count === 2 ? 'double'
    : item.mode === 'long' || (Number.isFinite(item.hold_ms) && item.hold_ms > 0) ? 'long' : null;
  if (variant) return { variant, ...(button && { button }) };
  return button ? { variant: button } : {};
}

// Deliberately omit keys, arbitrary strings, request IDs, errors and native
// control receipts. Concurrent MCP batches can finish out of submission order.
export function actionFeed(recorder, menuButton) {
  const recent = [], batches = new Map();
  let sequence = 0;
  const types = new Set(['mouse', 'keyboard', 'click', 'move', 'drag', 'key', 'wait', 'pause', 'resume', 'wait_ticks', 'save', 'load', 'screenshot']);
  function submit(items, offset, timestamp, request, turn = sequence + 1, requestId) {
    sequence = turn;
    const rows = items.map((item, index) => {
      const type = types.has(item?.type) ? item.type : 'unknown';
      const row = { n: offset + index + 1, turn, timestamp, type, state: 'submitted', ...mouseDetails(item, menuButton) };
      const fields = { mouse: ['x', 'y', 'buttons'], click: ['x', 'y'], move: ['x', 'y'], drag: ['from_x', 'from_y', 'x', 'y'],
        wait: ['ms'], wait_ticks: ['ticks'], save: ['id'], load: ['id'] };
      for (const field of fields[type] ?? []) if (Number.isFinite(item[field])) row[field] = item[field];
      return row;
    });
    recorder?.submit(rows);
    recent.push(...rows.slice(-32));
    // Keep complete turns so the oldest selectable path has its start.
    while (recent.length > 80) {
      const next = recent.findIndex(row => row.turn !== recent[0].turn);
      recent.splice(0, next > 0 ? next : recent.length - 80);
    }
    batches.set(request, { rows, requestId });
    if (batches.size > 256) batches.delete(batches.keys().next().value);
  }
  // Match a frame to the request in memory only. Keep the first sample
  // of each step, even when two clients have pending batches.
  function sample(requestId, index, timestamp) {
    if (typeof requestId !== 'string' || !Number.isInteger(index)) return;
    for (const batch of batches.values()) {
      if (batch.requestId !== requestId) continue;
      const row = batch.rows[index];
      if (!row || row.stepMs != null) return;
      const elapsed = Date.parse(timestamp) - Date.parse(row.timestamp);
      if (elapsed >= 0) row.stepMs = elapsed;
      return;
    }
  }
  function finish(event, request) {
    const standalone = event.type === 'action_receipt';
    if (!standalone && !(event.type === 'mcp' && event.params?.name === 'act') && event.type !== 'mcp_error') return;
    const key = standalone ? undefined : request;
    const batch = batches.get(key)?.rows;
    if (!batch) return;
    batches.delete(key);
    const result = standalone ? event : event.result;
    let receipt;
    try { receipt = JSON.parse(result.content.find(item => item.type === 'text').text); } catch { /* Missing receipt. */ }
    batch.forEach((row, i) => {
      if (Number.isFinite(Date.parse(event.timestamp))) row.received = Date.parse(event.timestamp);
      const step = receipt?.steps?.[i];
      if (receipt?.replayed) row.state = 'replayed';
      else if (['failed', 'skipped', 'stopped'].includes(step?.state)) row.state = step.state;
      else if (step && !step.state) row.state = 'done';
      else row.state = result?.isError || result?.is_error ? 'error' : 'unknown';
    });
    recorder?.finish(batch, event.timestamp);
  }
  function completeStep(offsets = [], states, stoppedMs, received) {
    // MCP supplies journal outcomes. The separate diagnostic runner
    // only reports an observation after completing the whole batch.
    const batch = batches.get(undefined)?.rows;
    if (!batch) return;
    batches.delete(undefined);
    for (const [i, row] of batch.entries()) {
      row.state = !states || states[i] === 'executed' ? 'done' : states[i];
      if (row.state === 'stopped' && row.type === 'wait') row.ms = stoppedMs;
      if (offsets[i] != null) row.stepMs = offsets[i];
      if (received != null) row.received = received;
    }
    recorder?.finish(batch, new Date().toISOString());
  }
  return { recent, submit, sample, finish, completeStep };
}
