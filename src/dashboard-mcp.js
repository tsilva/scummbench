import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { root, json } from './contracts.js';
import { McpClient } from './process.js';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const maxBody = 1024 * 1024;
const sessionOperations = ['start', 'close'];

// The backbone still hosts the private frame feed used by spectator.js.
// Only standalone stdio clients can control a native spectator window.
function dashboardCatalog(catalog) {
  const session = catalog.tools.find(tool => tool.name === 'session');
  if (session) {
    session.description = 'Start requires a scope UUID as run_id. It returns immediately and reuses the active game unless restart=true. Poll status for readiness. Reuse run_id with mode=continue to restore saves. Close ends the game and clears history while preserving saves. Watch live in the ScummBench dashboard.';
    const properties = session.inputSchema?.properties;
    if (properties?.operation) {
      properties.operation.enum = sessionOperations;
      delete properties.session_id;
      if (properties.run_id) properties.run_id.description = 'Required scope UUID for start.';
    }
  }
  return catalog;
}

export async function dashboardOptions() {
  const local = await json(path.join(root, '.local/dashboard.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return {};
  });
  const playerDir = local.playerDir ?? path.resolve(root, '../agentscumm');
  const scummweb = local.scummweb ?? process.env.SCUMMWEB_DIR ?? path.resolve(root, '../scummweb');
  if (![playerDir, scummweb].every(p => path.isAbsolute(p))) throw new Error('Invalid dashboard checkout');
  return { playerDir, scummweb, baseUrl: local.baseUrl ?? 'https://scummweb.tsilva.eu' };
}

// Streamable HTTP, JSON responses only. Each client owns a supervised gateway.
// No player paths, launch arguments or usage reports are accepted over HTTP.
export function dashboardMcp({ playerDir, scummweb, baseUrl, profiles = path.join(root, '.local/mcp-profiles') }) {
  const sessions = new Map();
  let discovery, stopping = false, workers = 0;
  async function connect(directory) {
    const env = {};
    for (const key of ['CODEX_HOME', 'SCUMMBENCH_RUNS_DIR', 'SCUMMBENCH_RECORD', 'SCUMMBENCH_RESULTS_UPLOADER_COMMAND']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    if (workers >= 8) throw new Error('Dashboard worker limit reached');
    const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
      '--player-dir', playerDir, '--scummweb', scummweb, '--', '--no-viewer', '--base-url', baseUrl, '--data-dir', directory], { env });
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
      try { return { handshake, catalog: dashboardCatalog(await client.request('tools/list')) }; }
      finally { await client.close(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  async function release(session) {
    sessions.delete(session.id);
    await Promise.allSettled([...session.pending.values()].map(entry => entry.done));
    await session.client?.close();
  }

  async function dispatch(session, message, entry) {
    const { name, arguments: args = {} } = message.params;
    if (entry.cancelled) throw new Error('Cancelled');
    if (name === 'session' && !sessionOperations.includes(args.operation)) {
      return failure('Use the ScummBench dashboard to watch. Only start and close are available.');
    }
    const start = name === 'session' && args.operation === 'start';
    if (start && (typeof args.run_id !== 'string' || !uuid.test(args.run_id))) {
      return failure('Prepare a run and supply its UUID in run_id.');
    }
    if (start && session.active && session.active !== args.run_id) {
      return failure('Close the current game before changing save scopes.');
    }
    // A scope maps to a server-generated profile ID, never a caller path.
    // The backbone takes an exclusive profile lock, including across restarts.
    if (start && !session.active) {
      const binding = path.join(profiles, args.run_id + '.profile');
      try { await writeFile(binding, session.profile, { mode: 0o600, flag: 'wx' }); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const id = await readFile(binding, 'utf8');
        if (!uuid.test(id)) throw new Error('Invalid profile');
        if (id !== session.profile) {
          await session.client?.close();
          session.client = undefined;
          session.profile = id;
        }
      }
    }
    if (session.client?.failure && name === 'status') {
      await session.client.close();
      session.client = undefined;
    }
    if (!session.client) {
      const { client } = await connect(path.join(profiles, session.profile));
      session.client = client;
    }
    if (entry.cancelled) throw new Error('Cancelled');
    const result = await session.client.request('tools/call', { name, arguments: args }, 70000,
      id => { entry.id = id; });
    // The gateway already bound the private feed. Errors can include a
    // nested runtime status even when the requested tool was not status.
    for (const block of result.content) {
      if (block.type !== 'text' || (name !== 'status' && !block.text.includes('"viewerUrl"'))) continue;
      let value;
      try { value = JSON.parse(block.text); } catch { continue; }
      if (!value || typeof value !== 'object') continue;
      delete value.viewerUrl;
      delete value.status?.viewerUrl;
      if (!result.isError && name === 'status') {
        if (value.scummbench) value.scummbench.spectator = 'dashboard';
        if (value.phase === 'idle' && !value.scummbench?.run_id) session.active = null;
      }
      block.text = JSON.stringify(value);
    }
    if (!result.isError && name === 'session') {
      if (start) session.active = args.run_id;
      if (args.operation === 'close') session.active = null;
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
    if (sid !== undefined && !session) return end(404);
    const version = req.headers['mcp-protocol-version'];
    if (version && !versions.includes(version)) return end(400);
    if (req.method === 'DELETE') {
      if (!session) return end(400);
      await release(session);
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
    if (method !== 'initialize' && (!session || sessions.get(sid) !== session)) return end(sid ? 404 : 400);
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
      sessions.set(key, { id: key, profile: randomUUID(), pending: new Map(), queue: Promise.resolve(), last: Date.now(), catalog });
      res.setHeader('Mcp-Session-Id', key);
      return reply({ ...handshake, capabilities: { tools: {} },
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0] });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply(session.catalog);
    if (method !== 'tools/call') return error(-32601, 'Unsupported MCP method');
    if (!session.catalog.tools.some(tool => tool.name === params?.name) || session.pending.has(id)
      || session.pending.size >= 32) return error(-32602, 'Invalid tool or duplicate request');
    const entry = {};
    session.pending.set(id, entry);
    entry.done = session.queue.then(() => dispatch(session, msg, entry));
    session.queue = entry.done.catch(() => {});
    try { return reply(await entry.done); }
    catch { return reply(failure('Worker unavailable. Check the player checkout, profile ownership and status before retrying.')); }
    finally { session.pending.delete(id); session.last = Date.now(); }
  }

  const sweep = setInterval(() => {
    for (const session of sessions.values()) {
      if (session.active || session.pending.size) continue;
      const idle = Date.now() - session.last;
      if (session.client && idle > 5 * 60_000) {
        const client = session.client;
        session.client = undefined;
        void client.close().catch(() => {});
      }
      if (idle > 30 * 60_000) {
        void release(session).catch(() => {});
      }
    }
  }, 60000).unref();
  return {
    handle,
    async close() {
      stopping = true;
      clearInterval(sweep);
      await Promise.allSettled([discovery, ...[...sessions.values()].map(release)]);
    },
  };
}
