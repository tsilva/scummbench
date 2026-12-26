import { existsSync } from 'node:fs';
import { libraryBridge } from './library-bridge.js';
import { installedGames } from './local-library.js';
import { unfinished } from './recovery.js';
import { actionReplies } from './action-replies.js';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { digest, root, json } from './contracts.js';
import { McpClient, clientTimeout } from './process.js';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const maxBody = 1024 * 1024;
const reconnectWindow = 10 * 60_000;
export async function dashboardOptions(options = {}) {
  const local = await json(path.join(root, '.local/dashboard.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return {};
  });
  const playerDir = local.playerDir ?? path.resolve(root, '../agentscumm');
  const scummweb = options.scummweb ?? local.scummweb ?? process.env.SCUMMWEB_DIR ?? path.resolve(root, '../scummweb');
  if (![playerDir, scummweb].every(p => path.isAbsolute(p))) throw new Error('Invalid dashboard checkout');
  if (local.runtime !== undefined && local.runtime !== 'headless') throw new Error('ScummBench MCP only supports headless games.');
  const games = local.games ?? process.env.SCUMMBENCH_HEADLESS_GAMES ?? path.join(scummweb, '.local/replay/games');
  const archives = options.library ?? local.library ?? process.env.SCUMMBENCH_LIBRARY;
  if (!path.isAbsolute(games) || (archives !== undefined && !path.isAbsolute(archives))) throw new Error('Use absolute library paths');
  if (options.library && !supportsPairing(scummweb))
    throw new Error('Use --scummweb with a checkout supporting automatic archive selection.');
  return { playerDir, scummweb, games, archives };
}

function supportsPairing(scummweb) {
  return existsSync(path.join(scummweb, 'agent-backbone/src/headless-library.js'))
    && existsSync(path.join(scummweb, 'app/scummbench-library.mjs'));
}

// Streamable HTTP, JSON responses only. Each client owns a supervised gateway.
// No player paths, launch arguments or usage reports are accepted over HTTP.
export function dashboardMcp({ playerDir, scummweb, games, archives, profiles = path.join(root, '.local/mcp-profiles') }) {
  const sessions = new Map();
  let discovery, stopping = false, workers = 0;
  async function connect(directory) {
    const env = archives ? { SCUMMBENCH_LIBRARY: archives } : {};
    for (const key of ['CODEX_HOME', 'SCUMMBENCH_RUNS_DIR', 'SCUMMBENCH_LIVE_CAPTURE', 'SCUMMBENCH_RECORD']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    if (workers >= 8) throw new Error('Dashboard worker limit reached');
    const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
      '--player-dir', playerDir, '--scummweb', scummweb, '--games', games, '--data-dir', directory], { env });
    workers++;
    client.process.closed.then(() => { workers--; });
    try { return { client, handshake: await client.connect() }; }
    catch (error) { await client.close(); throw error; }
  }

  // Codex discovers tools in threads that never play. Share just the schema,
  // never an initialized game, a profile, or a usage cursor.
  async function discover() {
    await mkdir(profiles, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(path.join(profiles, 'catalog-'));
    try {
      const { client, handshake } = await connect(dir);
      try {
        const catalog = await client.request('tools/list');
        return { handshake, catalog };
      } finally { await client.close(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  async function release(session) {
    clearTimeout(session.expiry);
    session.retiring ??= (async () => {
      await Promise.allSettled([...session.pending.values()].map(entry => entry.done));
      await session.parking;
      await session.client?.close();
      sessions.delete(session.id);
    })();
    await session.retiring;
  }

  // The old HTTP ID stops working immediately. A host may tear down its
  // transport during reconnect, so keep a live game briefly unless closed.
  async function detach(session) {
    session.detached = true;
    await session.queue;
    if (sessions.get(session.id) !== session) return;
    if (!session.active || session.client?.failure) return release(session);
    session.expiry = setTimeout(() => void release(session).catch(() => {}), reconnectWindow).unref();
  }

  async function fromDisk(session, args) {
    const run = await unfinished(args.run_id, args.previous_session_id);
    if (!uuid.test(run.profile) || stopping || session.detached) return failure('Session unavailable.');
    await session.client?.close();
    session.profile = run.profile;
    session.client = (await connect(path.join(profiles, session.profile))).client;
    if (!session.active) session.replies.discard();
    try {
      const result = await forward(session, 'session', args);
      if (result.isError) throw Error('Session replay failed');
      return result;
    } catch (error) {
      await session.client.close();
      session.client = undefined;
      throw error;
    }
  }

  async function resume(session, args, entry) {
    if (Object.keys(args).some(key => !['operation', 'run_id', 'previous_session_id'].includes(key))
      || typeof args.run_id !== 'string' || !uuid.test(args.run_id)
      || typeof args.previous_session_id !== 'string' || !uuid.test(args.previous_session_id)) {
      return failure('Resume requires the original run_id and previous_session_id only.');
    }
    if (session.active || session.pending.size !== 1 || session.detached || stopping) {
      return failure('Resume requires an idle connection.');
    }
    const matches = s => s.active?.runId === args.run_id && s.active.sessionId === args.previous_session_id;
    const owner = [...sessions.values()].find(matches);
    if (owner?.resuming) return failure('Another connection is already resuming this game.');
    // The response can disappear before its batch finishes. Drain accepted
    // calls, then recheck ownership in case of a close or competing resume.
    if (owner) await owner.queue;
    await owner?.parking;
    await owner?.retiring;
    if (stopping || session.detached || entry.cancelled) return failure('Resume interrupted.');
    if (!owner || !owner.client || owner.client.failure || sessions.get(owner.id) !== owner || !matches(owner)) {
      if (owner?.pending.size || [...sessions.values()].some(s => s !== owner && matches(s)))
        return failure('Another connection owns this game.');
      if (owner && matches(owner)) await release(owner);
      return fromDisk(session, args);
    }
    if (owner.pending.size) return failure('Previous request still pending. Retry resume only after it finishes.');

    // Transfer ownership synchronously. A late POST or DELETE on the previous
    // transport must never reach the worker or interrupt the new owner.
    const idle = session.client;
    sessions.delete(owner.id);
    clearTimeout(owner.expiry);
    session.replies.discard();
    session.client = owner.client;
    session.profile = owner.profile;
    session.active = owner.active;
    if (idle) await idle.close().catch(() => {});
    // A resume is a read on the original worker. Never send a start, replay
    // a batch or forward cancellation to the game during the handoff.
    const result = await forward(session, 'session', { operation: 'status' });
    if (result.isError) return result;
    const state = JSON.parse(result.content[0].text);
    if (state.phase !== 'ready' || state.sessionId !== args.previous_session_id || state.runId !== args.run_id) {
      return failure('The original game is no longer ready. Check status before further input.');
    }
    return result;
  }

  async function dispatch(session, message, entry) {
    const { name, arguments: args = {} } = message.params;
    if (entry.cancelled) throw new Error('Cancelled');
    if (name === 'session' && !session.catalog.tools.find(t => t.name === 'session').inputSchema.properties.operation.enum.includes(args?.operation)) {
      return failure('Use the ScummBench dashboard to watch. Unsupported session operation.');
    }
    if (name === 'session' && args.operation === 'resume') return resume(session, args, entry);
    const start = name === 'session' && args.operation === 'start';
    if (start && (typeof args.run_id !== 'string' || !uuid.test(args.run_id))) {
      return failure('Prepare a run and supply its UUID in run_id.');
    }
    if (start && session.active && session.active.runId !== args.run_id) {
      return failure('Close the current game before changing run scopes.');
    }
    if (start && [...sessions.values()].some(other => other !== session
      && (other.active?.runId === args.run_id || other.starting === args.run_id))) {
      return failure('Run scope is already active on another connection. Use resume with the original sessionId after transport loss.');
    }
    if (start) session.starting = args.run_id;
    const status = name === 'session' && args.operation === 'status';
    await session.parking;
    if (session.client?.failure && (status || session.active)) {
      await session.client.close();
      session.client = undefined;
    }
    if (!session.client && session.active) {
      const restored = await fromDisk(session, { operation: 'resume', run_id: session.active.runId,
        previous_session_id: session.active.sessionId });
      if (restored.isError || status) return restored;
    }
    if (!session.client) {
      const { client } = await connect(path.join(profiles, session.profile));
      session.client = client;
    }
    if (entry.cancelled) throw new Error('Cancelled');
    if (name === 'act') return session.replies.execute(message.id, args, () => forward(session, name, args, entry));
    if (name === 'session' && ['start', 'close', 'reload'].includes(args.operation)) session.replies.discard();
    return forward(session, name, args, entry);
  }

  async function forward(session, name, args, entry) {
    const start = name === 'session' && args.operation === 'start';
    const status = name === 'session' && ['status', 'resume'].includes(args.operation);
    const closing = name === 'session' && args.operation === 'close';
    const result = await session.client.request('tools/call', { name, arguments: args }, clientTimeout(name, args),
      id => { if (entry) entry.id = id; });
    // The gateway already bound the private feed. Errors can include a
    // nested runtime status even when the requested tool was not status.
    for (const block of result.content) {
      if (block.type !== 'text' || (!status && !start && !closing && !block.text.includes('"viewerUrl"'))) continue;
      let value;
      try { value = JSON.parse(block.text); } catch { continue; }
      if (!value || typeof value !== 'object') continue;
      delete value.viewerUrl;
      delete value.status?.viewerUrl;
      if (closing && value.phase === 'idle') session.active = null;
      if (!result.isError && (status || start)) {
        if (value.scummbench) value.scummbench.spectator = 'dashboard';
        if (value.phase === 'ready') session.active = { runId: value.runId, sessionId: value.sessionId };
        if (status && value.phase === 'idle' && !value.scummbench?.run_id) session.active = null;
        if (value.mcp_runtime) value.mcp_runtime.recovery = 'Resume with runId and sessionId after HTTP loss. Check recovery and recover the last turn before new input. Never retry uncertain input.';
      }
      block.text = JSON.stringify(value);
    }
    return result;
  }

  const failure = error => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error }) }] });
  async function handle(req, res) {
    const end = (status, data) => {
      if (data !== undefined) res.setHeader('Content-Type', 'application/json');
      res.writeHead(status).end(data === undefined ? undefined : JSON.stringify(data));
    };
    // This endpoint is exclusively for local non-browser clients.
    if (req.headers.host !== '127.0.0.1:' + req.socket.localPort || req.headers.origin !== undefined
        || req.headers['sec-fetch-site'] !== undefined) return end(403);
    if (stopping) return end(503);
    if (!['POST', 'DELETE'].includes(req.method)) { res.setHeader('Allow', 'POST, DELETE'); return end(405); }
    const sid = req.headers['mcp-session-id'];
    const session = sessions.get(sid);
    if (sid !== undefined && (!session || session.detached)) return end(404);
    const version = req.headers['mcp-protocol-version'];
    if (version && !versions.includes(version)) return end(400);
    if (req.method === 'DELETE') {
      if (!session) return end(400);
      await detach(session);
      return end(204);
    }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return end(415);
    let msg;
    try {
      let size = 0;
      const body = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBody) return end(413);
        body.push(chunk);
      }
      msg = JSON.parse(Buffer.concat(body));
    } catch { return end(400); }
    if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return end(400);
    const { id, method, params } = msg;
    const reply = result => end(200, { jsonrpc: '2.0', id, result });
    const error = (code, message) => end(200, { jsonrpc: '2.0', id, error: { code, message } });
    if (method !== 'initialize' && (!session || session.detached || sessions.get(sid) !== session)) return end(sid ? 404 : 400);
    if (session) session.last = Date.now();
    if (id === undefined) {
      if (!session || !method.startsWith('notifications/')) return end(400);
      if (method === 'notifications/cancelled') {
        const entry = session.pending.get(params?.requestId);
        if (entry) {
          entry.cancelled = true;
          if (entry.id !== undefined) session.client.cancel(entry.id);
        }
      }
      return end(202);
    }
    if (stopping) return end(503);
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return end(400);
    if (method === 'initialize') {
      if (session || !params?.protocolVersion) return end(400);
      discovery ??= discover().catch(err => { discovery = undefined; throw err; });
      const { handshake, catalog } = await discovery;
      if (stopping || sessions.size >= 128) return end(503);
      const key = randomUUID();
      sessions.set(key, { id: key, profile: randomUUID(), replies: actionReplies(), pending: new Map(), queue: Promise.resolve(), last: Date.now(), catalog });
      res.setHeader('Mcp-Session-Id', key);
      return reply({ ...handshake, capabilities: { tools: {} },
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0] });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply(session.catalog);
    if (method !== 'tools/call') return error(-32601, 'Unsupported MCP method');
    if (session.resuming) return reply(failure('Wait for resume to finish before sending more requests.'));
    const hash = params?.name === 'act' && digest(JSON.stringify(params.arguments ?? {}));
    const pending = session.pending.get(id);
    if (hash && pending?.hash === hash) {
      try { return reply(await pending.done); }
      catch { return reply(failure('Worker unavailable. Check status before further input.')); }
    }
    if (!session.catalog.tools.some(tool => tool.name === params?.name) || session.pending.has(id)
      || session.pending.size >= 32) return error(-32602, 'Invalid tool or duplicate request');
    const resuming = params.name === 'session' && params.arguments?.operation === 'resume';
    if (resuming) {
      if (session.pending.size) return reply(failure('Resume requires an idle connection.'));
      session.resuming = true;
    }
    const entry = { hash };
    session.pending.set(id, entry);
    entry.done = session.queue.then(() => dispatch(session, msg, entry));
    session.queue = entry.done.catch(() => {});
    try { return reply(await entry.done); }
    catch { return reply(failure('Worker unavailable. Check the player checkout, profile ownership and status before retrying.')); }
    finally {
      if (params.name === 'session' && params.arguments?.operation === 'start') session.starting = null;
      if (resuming) session.resuming = false;
      session.pending.delete(id);
      session.last = Date.now();
    }
  }

  const sweep = setInterval(() => {
    for (const session of sessions.values()) {
      if (session.detached || session.retiring || session.parking || session.pending.size) continue;
      const idle = Date.now() - session.last;
      if (session.client && idle > (session.active ? reconnectWindow : 5 * 60_000)) {
        const client = session.client;
        session.client = undefined;
        session.parking = client.close().finally(() => { session.parking = undefined; });
      }
      if (idle > 30 * 60_000) {
        void release(session).catch(() => {});
      }
    }
  }, 60000).unref();
  let listing;
  return {
    handle,
    bridge: archives && supportsPairing(scummweb)
      ? libraryBridge(archives, path.join(profiles, 'library-links')) : undefined,
    async library() {
      listing ??= installedGames(scummweb, games, archives).then(map => [...map.keys()].sort())
        .finally(() => { listing = undefined; });
      return listing;
    },
    async close() {
      stopping = true;
      clearInterval(sweep);
      await Promise.allSettled([discovery, ...[...sessions.values()].map(release)]);
    },
  };
}
