import { createInterface } from 'node:readline';
import path from 'node:path';
import { McpClient, gatewayTimeout, textResult } from './process.js';
import { root } from './contracts.js';
import { usageReporter } from './codex-usage.js';
import { actionReplies } from './action-replies.js';
import { playerConnection } from './player-mcp.js';
import { SetupError } from './local-run.js';
import { gitRevision } from './backend.js';

export class RuntimeError extends SetupError {}
function requireThat(condition, message) { if (!condition) throw new RuntimeError(message); }

export function gatewayEnvironment(env = process.env) {
  const names = ['SCUMMBENCH_PLAYER', 'SCUMMWEB_DIR', 'SCUMMBENCH_RUNS_DIR',
    'SCUMMBENCH_LIVE_CAPTURE', 'SCUMMBENCH_RECORD', 'SCUMMBENCH_HEADLESS_GAMES', 'SCUMMBENCH_LIBRARY'];
  return Object.fromEntries(names.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
}

const content = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const contract = catalog => canonical(catalog.tools.map(({ name, inputSchema, outputSchema }) => ({ name, inputSchema, outputSchema })).sort((a, b) => a.name.localeCompare(b.name)));

export function committedRevisions(status) {
  const gateway = gitRevision(root);
  const backbone = gitRevision(status.scummbench.backbone_directory);
  requireThat(gateway.commit_id && gateway.dirty === false && backbone.commit_id && backbone.dirty === false,
    'Commit all pending ScummBench and ScummWEB changes before reloading.');
  return { gateway, backbone };
}

// The host-facing process survives child exits. All gameplay still goes through
// a fresh ScummBench gateway; no controls or puzzle logic live in this wrapper.
export async function supervise(argv, { playerDir, input = process.stdin, output = process.stdout,
  checkReload = committedRevisions,
  makeClient = args => new McpClient(process.execPath, ['--liftoff-only', path.join(root, 'src/gateway-worker.js'), ...args], {
    cwd: process.cwd(), env: gatewayEnvironment(),
  }),
} = {}) {
  // The trusted host selects the player checkout. HTTP callers cannot supply
  // a rollout, environment, filesystem path or accounting metadata.
  const player = playerConnection();
  const replies = actionReplies();
  const standalone = process.env.SCUMMBENCH_PLAYER && process.env.SCUMMBENCH_CODEX_USAGE === '1';
  const collector = () => (playerDir || standalone)
    ? usageReporter({ directory: path.join(playerDir || root, '.local/usage-scopes') }) : undefined;
  let report = collector();
  let accounting = Promise.resolve();
  let client, handshake, catalog, lastStatus, profile, generation = 0, reloading = false, closing = false, initialized = false;
  const pending = new Map();
  const operations = new Set();
  const retiring = new WeakMap();
  const stop = selected => {
    if (!selected) return Promise.resolve();
    if (!retiring.has(selected)) retiring.set(selected, Promise.resolve().then(() => selected.close()));
    return retiring.get(selected);
  };
  const send = message => output.write(JSON.stringify(message) + '\n');
  const snapshot = () => ({ pid: process.pid, gateway_pid: client?.process.child.pid ?? null, generation, backend_available: Boolean(client && !client.failure),
    reloading, data_directory: profile ?? null, recovery: 'After worker loss, status verifies the recorded prefix. Recover the turn before new input. Never retry uncertain input.' });
  const running = async () => {
    const status = textResult(await client.call('status'));
    requireThat(status.scummbench?.mediated === true && status.scummbench?.results_owner === 'scummbench', 'ScummBench mediation is required.');
    lastStatus = status;
    return status;
  };
  const start = async expected => {
    const next = makeClient(argv);
    try {
      const nextHandshake = await next.connect();
      const nextCatalog = await next.request('tools/list');
      const nextStatus = textResult(await next.call('status'));
      requireThat(nextStatus.scummbench?.mediated === true && nextStatus.scummbench?.results_owner === 'scummbench', 'ScummBench mediation is required.');
      requireThat(nextStatus.inputVersion === 2 && ['mouse', 'keyboard'].every(name => nextStatus.capabilities?.includes(name)),
        'This ScummWEB installation lacks gesture protocol v2. Select a compatible driver and reconnect.');
      requireThat(!nextCatalog.nextCursor, 'Paginated tool discovery requires a new host connection.');
      if (catalog) requireThat(contract(catalog) === contract(nextCatalog) && handshake.protocolVersion === nextHandshake.protocolVersion,
        'MCP tool schemas or protocol changed; reconnect this server through the host.');
      if (profile) requireThat(nextStatus.dataDir === profile, 'Replacement profile directory does not match.');
      if (expected) {
        requireThat(nextStatus.scummbench.source_revision?.commit_id === expected.gateway.commit_id
          && nextStatus.scummbench.source_revision?.dirty === false
          && nextStatus.sourceRevision?.repository === 'scummweb'
          && nextStatus.sourceRevision?.commit_id === expected.backbone.commit_id && nextStatus.sourceRevision?.dirty === false,
        'Replacement startup revisions do not match the clean checkouts.');
      }
      client = next; handshake = nextHandshake; catalog = nextCatalog; lastStatus = nextStatus;
      profile ??= typeof nextStatus.dataDir === 'string' && path.isAbsolute(nextStatus.dataDir) ? nextStatus.dataDir : undefined;
      generation++;
      // Reap the owned worker group immediately on a crash, rather than keeping
      // an old PID to kill later.
      next.process.closed.then(() => { if (client === next) void stop(next).catch(() => {}); });
      return nextStatus;
    } catch (error) { await stop(next); throw error; }
  };
  const reload = async () => {
    requireThat(!reloading && pending.size === 0, 'Wait for all outstanding MCP requests before reloading.');
    requireThat(profile, 'Profile directory is unknown; reconnect through the host.');
    requireThat(!argv.some(arg => arg === '--stop-condition' || arg.startsWith('--stop-condition=')),
      'A private trial requires a new host connection.');
    reloading = true;
    try {
      const status = client && !client.failure ? await running() : lastStatus;
      // Unknown state must not be treated as an idle game. A crashed child is
      // already lost, so only that case can recover without an idle receipt.
      if (client && !client.failure) requireThat(status.phase === 'idle' && !status.sessionId && !status.scummbench.run_id,
        'Game is active. Close the session before reloading.');
      const expected = await checkReload(status);
      const previous = client;
      client = undefined;
      await stop(previous);
      report = collector();
      await start(expected);
    } finally { reloading = false; }
  };
  async function reconnect() {
    const saved = lastStatus;
    if (!saved?.sessionId || !saved.runId) return reload();
    requireThat(saved.phase === 'ready', 'The previous session was not resumable.');
    reloading = true;
    try {
      await stop(client);
      await start();
      const restored = await client.request('tools/call', { name: 'session', arguments: {
        operation: 'resume', run_id: saved.runId, previous_session_id: saved.sessionId } }, 3600000);
      const state = textResult(restored);
      requireThat(state.sessionId === saved.sessionId && state.runId === saved.runId && state.recovery, 'Session verification failed.');
      await report?.restore(saved.runId, restored.accounting);
      lastStatus = { ...saved, ...state };
    } catch {
      await stop(client);
      lastStatus = saved;
      throw new RuntimeError('Could not verify the recorded session. No new input was sent.');
    } finally { reloading = false; }
  }
  const cancelled = new Set(), queued = new Set();
  const pass = async request => {
    const name = request.params?.name;
    requireThat(!reloading, 'Wait for the current reload.');
    const operation = request.params?.arguments?.operation;
    if (!client || client.failure) {
      if (name === 'status' || lastStatus?.runId || operation === 'resume') await reconnect();
    }
    requireThat(client && !client.failure, 'Gateway unavailable. Check session status before further input.');
    pending.set(request.id, undefined);
    try {
      if (report && operation !== 'resume' && !request.params?._meta?.['scummbench.dev/followup'] && request.method === 'tools/call') {
        accounting = accounting.then(() => report(request));
        await accounting;
        const usage = request.params._meta?.['scummbench.dev/usage'];
        if (usage) usage.cursor = report.checkpoint();
      }
      requireThat(!cancelled.has(request.id), 'Cancelled before dispatch');
      const result = await client.request(request.method, request.params, gatewayTimeout(name, request.params?.arguments), id => pending.set(request.id, id));
      if (result.recordingFailed) lastStatus = undefined;
      if (name === 'session' && !result.isError && ['start', 'resume', 'close'].includes(operation)) {
        lastStatus = textResult(result);
        if (operation === 'resume') await report?.restore(lastStatus.runId, result.accounting);
      }
      if (request.method === 'tools/call' && name === 'status' && !result.isError) {
        lastStatus = textResult(result);
        return content({ ...lastStatus, mcp_runtime: snapshot() });
      }
      return result;
    } finally { pending.delete(request.id); }
  };
  const handle = async request => {
    if (request.method === 'notifications/cancelled') {
      if (queued.has(request.params?.requestId)) cancelled.add(request.params.requestId);
      const id = pending.get(request.params?.requestId);
      if (id !== undefined) client?.cancel(id);
      return;
    }
    if (request.id === undefined) return;
    try {
      let result;
      if (request.method === 'initialize') {
        requireThat(!initialized, 'Connection is already initialized.');
        initialized = true;
        result = { ...handshake, serverInfo: { name: 'scummbench', version: lastStatus.scummbench.version },
          instructions: 'Virtual time freezes between calls.'
            + ' Use session start, then act with screenshot-relative coordinates. Never retry uncertain inputs.' };
      } else {
        requireThat(initialized && !closing, 'Connection is not initialized.');
        const { name, arguments: parameters = {} } = request.params ?? {};
        if (request.method === 'ping') result = {};
        else if (request.method === 'tools/list') result = player.catalog;
        else {
          requireThat(request.method === 'tools/call' && !cancelled.has(request.id), 'Invalid or cancelled request');
          // A start may need a status poll and an initial capture. Charge the
          // public call once and keep the internal marker out of client control.
          let first = true;
          const submit = () => player.call(name, parameters, (tool, args) => {
            const meta = first ? { ...request.params._meta } : { 'scummbench.dev/followup': true };
            if (first) delete meta['scummbench.dev/followup'];
            first = false;
            return pass({ ...request, params: { name: tool, arguments: args, ...(Object.keys(meta).length && { _meta: meta }) } });
          }, reload);
          if (name === 'act') result = await replies.execute(request.id, parameters, submit);
          else {
            if (name === 'session' && ['start', 'close', 'reload'].includes(parameters?.operation)) replies.discard();
            result = await submit();
          }
        }
      }
      send({ jsonrpc: '2.0', id: request.id, result });
    } catch (error) {
      // Only supervisor checks are suitable for display. Child diagnostics can
      // contain private configuration; the stdio client's failures stay generic.
      const message = error instanceof RuntimeError ? error.message
        : 'Gateway connection lost. Check session status and recover the last turn before sending input.';
      if (request.method === 'tools/call') send({ jsonrpc: '2.0', id: request.id, result: { ...content({ error: message, mcp_runtime: snapshot() }), isError: true } });
      else send({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message } });
    }
  };
  await start();
  const lines = createInterface({ input });
  const shutdown = () => { closing = true; lines.close(); input.destroy(); };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
  let serial = Promise.resolve();
  lines.on('line', line => {
    let request;
    try { request = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); return; }
    const ordered = request.id !== undefined;
    if (ordered && queued.size && request.method === 'tools/call' && request.params?.name === 'session'
        && request.params.arguments?.operation === 'reload') {
      send({ jsonrpc: '2.0', id: request.id, result: { ...content({ error: 'Wait for all outstanding MCP requests before reloading.' }), isError: true } });
      return;
    }
    if (ordered) queued.add(request.id);
    const task = (ordered ? serial.then(() => handle(request)) : handle(request)).finally(() => {
      if (ordered) { queued.delete(request.id); cancelled.delete(request.id); }
      operations.delete(task);
    });
    if (ordered) serial = task.catch(() => {});
    operations.add(task);
  });
  try { await new Promise(resolve => lines.once('close', resolve)); await Promise.allSettled([...operations]); }
  finally {
    closing = true;
    process.removeListener('SIGTERM', shutdown); process.removeListener('SIGINT', shutdown);
    await stop(client);
  }
}
