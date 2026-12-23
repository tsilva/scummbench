import { createInterface } from 'node:readline';
import { mkdir, appendFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { root, json, requireThat } from './contracts.js';
import { archiveContent } from './runner.js';
import { gitRevision } from './backend.js';
import { resolveHeadless } from './backbone.js';
import { headlessBackend } from './headless-mcp.js';
import { createMeter, validateUsage, interactiveSummary } from './meter.js';
import { openaiPrices } from './openai-prices.js';
import { playerPrices, SetupError } from './local-run.js';

// The launcher declares its own identity. The MCP host may serve many
// different agents, so its clientInfo is not a reliable player identity.
function playerIdentity(value, provenance = 'launcher-declared') {
  if (value === undefined) return null;
  const { name, version, commit_id, dirty } = value;
  requireThat(typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)
    && typeof version === 'string' && /^[a-zA-Z0-9._+-]{1,64}$/.test(version)
    && (commit_id === null || typeof commit_id === 'string' && /^[a-f0-9]{40}$/.test(commit_id))
    && (dirty === null || typeof dirty === 'boolean'), 'Invalid player identity');
  return { label: name, version, commit_id, dirty, provenance };
}

// Only the trusted host selects the engine, extracted game root and trial files.
export async function prepareGateway(argv) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args: argv, options: {
    games: string, scummweb: string, 'player-dir': string, 'data-dir': string, 'stop-condition': string,
  } });
  const backbone = await resolveHeadless(values.scummweb).catch(() => {
    throw new SetupError('ScummBench MCP requires a ScummWEB checkout with the headless backbone.');
  });
  const playerDir = values['player-dir'], dataDir = values['data-dir'], condition = values['stop-condition'];
  const games = values.games ?? process.env.SCUMMBENCH_HEADLESS_GAMES ?? path.join(backbone.directory, '.local/replay/games');
  if (![games, playerDir, dataDir].every(value => value === undefined || path.isAbsolute(value)))
    throw new SetupError('Use absolute paths for games, player and data directories.');
  if (condition !== undefined && (!condition || !dataDir))
    throw new SetupError('A private stop condition requires an isolated --data-dir.');
  return { backbone, playerDir, games, dataDir, condition };
}

export async function serve(argv) {
  const { backbone, playerDir, games, dataDir, condition } = await prepareGateway(argv);
  const sourceRevision = gitRevision(root), backboneRevision = gitRevision(backbone.directory);
  const declared = playerDir || !process.env.SCUMMBENCH_PLAYER ? null : playerIdentity(JSON.parse(process.env.SCUMMBENCH_PLAYER));
  let player = declared;
  const checkoutPlayer = async () => {
    const revision = gitRevision(playerDir);
    const { name, version } = await json(path.join(playerDir, 'package.json'));
    const after = gitRevision(playerDir);
    requireThat(revision.commit_id && !revision.dirty && revision.commit_id === after.commit_id && !after.dirty,
      'Player checkout must be stable and clean');
    return playerIdentity({ name, version, ...revision }, 'session-checkout');
  };
  let meter, batches, sequence;
  const store = path.resolve(process.env.SCUMMBENCH_RUNS_DIR ?? path.join(root, 'runs/interactive'));
  const manifestName = 'mcp-run.json';
  const engine = await headlessBackend({ directory: backbone.directory, games, condition,
    dataDir: dataDir ?? path.join(store, '.profile'), revision: backboneRevision });
  const version = (await json(path.join(root, 'package.json'))).version;
  let run, finishingRun, tail = Promise.resolve(), closing = false;
  const write = event => {
    if (!run) return Promise.resolve();
    const selected = run;
    tail = tail.then(async () => {
      const normalized = structuredClone(event);
      if (normalized.result?.content) normalized.result.content = await archiveContent(normalized.result.content, selected.directory);
      const row = { timestamp: new Date().toISOString(), ...normalized };
      await appendFile(path.join(selected.directory, 'mcp.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
      if (event.type === 'mcp_request' && event.method === 'tools/call') {
        selected.usage.tool_calls++;
        if (event.params?.name === 'act' && Array.isArray(event.params.arguments?.actions)) {
          selected.usage.submitted_actions += event.params.arguments.actions.length;
        }
      }
      if (event.type === 'mcp' && ['observe', 'act'].includes(event.params?.name))
        selected.usage.observations += event.result.content.filter(b => b.type === 'image').length;
      if ((event.type === 'mcp' && event.result?.isError) || event.type === 'mcp_error') selected.usage.tool_errors++;
    });
    return tail;
  };
  // The launcher attaches the delta to the command it funded. Consume it before
  // dispatch, without forwarding accounting or host metadata to game controls.
  const record = calls => {
    const cumulative_usd = meter.add(calls ?? undefined);
    return write({ type: 'model_usage', calls, batch: ++batches, cumulative_usd });
  };
  const consume = async report => {
    const contiguous = Number.isSafeInteger(report?.sequence) && report.sequence === sequence + 1;
    sequence = report?.sequence;
    if (!contiguous || report?.provider !== 'openai' || !Array.isArray(report.calls)) return record(null);
    const calls = report.calls;
    try {
      for (let i = 0; i < calls.length; i += 256) validateUsage(calls.slice(i, i + 256));
    } catch { return record(null); }
    // Queue the complete delta in order before another request can enter.
    for (let i = 0; i < calls.length; i += 256) record(calls.slice(i, i + 256));
    return tail;
  };
  const finishRun = async reason => {
    if (!run) return finishingRun;
    const selected = run;
    if (player) selected.model_usage = interactiveSummary(meter, selected, reason);
    run = undefined;
    finishingRun = (async () => {
      await tail;
      await engine.finish();
      const temporary = path.join(selected.directory, '.run-' + randomUUID());
      await writeFile(temporary, JSON.stringify({ ...selected, status: 'stopped', reason,
        finished_at: new Date().toISOString() }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temporary, path.join(selected.directory, manifestName));
    })();
    return finishingRun;
  };
  const metadata = () => ({ mediated: true, version, source_revision: sourceRevision,
    backbone_directory: backbone.directory, ...(player && (!playerDir || run) && { agent: player }),
    run_id: run?.run_id ?? null, run_directory: run?.directory ?? null, results_owner: 'scummbench' });
  const send = value => process.stdout.write(JSON.stringify(value) + '\n');
  const close = async (reason, code = 0) => {
    if (closing) return;
    closing = true;
    try { await finishRun(reason); }
    catch { code = 1; }
    try { await engine.finish(); }
    catch { code = 1; }
    process.exitCode = code;
    input.close(); process.stdin.destroy();
  };
  const handshake = { protocolVersion: '2024-11-05', capabilities: { tools: {} },
    serverInfo: { name: 'scummbench', version } };
  const input = createInterface({ input: process.stdin });
  const operations = new Set();
  const inFlight = new Set(), cancelled = new Set();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void close(signal); });
  const handle = async request => {
    if (request.method === 'notifications/cancelled') {
      const id = request.params?.requestId;
      if (inFlight.has(id)) engine.cancel();
      else cancelled.add(id);
      await write({ type: 'mcp_cancellation', request_id: id });
      return;
    }
    if (request.id === undefined) return;
    const meta = request.params?._meta;
    const report = meta?.['scummbench.dev/usage'];
    const followup = meta?.['scummbench.dev/followup'] === true && ['status', 'observe'].includes(request.params.name);
    if (followup) delete meta['scummbench.dev/followup'];
    if (report !== undefined || followup) {
      delete meta['scummbench.dev/usage'];
      if (!Object.keys(meta).length) delete request.params._meta;
    }
    try {
      let result;
      if (request.method === 'initialize') result = { ...handshake,
        instructions: `${handshake.instructions ?? ''} All gameplay is mediated and recorded by ScummBench. Require status.scummbench.mediated=true.` };
      else if (request.method === 'ping') result = {};
      else if (request.method === 'tools/list') result = { tools: ['act', 'list_games', 'status', 'session', 'observe'].map(name => ({ name })) };
      else if (request.method === 'tools/call') {
        await tail; // A failed evidence writer must block later game inputs.
        const { name, arguments: parameters = {} } = request.params ?? {};
        const start = name === 'session' && parameters.operation === 'start';
        if (!followup && run?.usage_reporting) await consume(report);
        const game = parameters.game ?? 'flight-of-the-amazon-queen';
        // ScummWEB reuses the active session on a repeated start. Keep its
        // original run ID, evidence and meter until an actual restart.
        let reuse = false;
        if (start && run && !parameters.restart && run.game_id === game) {
          const status = engine.status();
          reuse = ['loading', 'ready'].includes(status.phase) && status.sessionId === run.mechanics_session_id;
        }
        if (start && !reuse) {
          const nextPlayer = playerDir ? await checkoutPlayer().catch(() => null) : declared;
          if (playerDir && !nextPlayer) {
            send({ jsonrpc: '2.0', id: request.id, result: { isError: true, content: [{ type: 'text',
              text: 'Check the configured player directory. Starting requires a stable, clean Git checkout and package version.' }] } });
            return;
          }
          const prices = nextPlayer && await playerPrices(nextPlayer.label);
          await finishRun('new_session');
          player = nextPlayer;
          const runId = randomUUID(), directory = path.join(store, runId);
          await mkdir(path.join(directory, 'screenshots'), { recursive: true, mode: 0o700 });
          const auto = player && report?.provider === 'openai' && Number.isSafeInteger(report.sequence) && report.sequence > 0;
          const rates = prices ?? (auto ? openaiPrices : null);
          if (player) { meter = createMeter(rates); batches = 0; sequence = report?.sequence; }
          run = { schema_version: 1, kind: 'interactive_mcp', runtime: 'headless', input_version: 2, run_id: runId, directory,
            game_id: game, started_at: new Date().toISOString(),
            status: 'in_progress', official_eligible: false, track: 'unspecified', results_owner: 'scummbench',
            usage: { tool_calls: 0, tool_errors: 0, observations: 0, submitted_actions: 0 },
            ...(auto && { usage_reporting: { mode: 'automatic', provider: 'openai',
              prices: prices ? 'local' : 'https://developers.openai.com/api/docs/pricing', default_tier: 'standard' } }),
            ...(player && { agent: player, prices: rates, category: 'full-game' }),
            scummbench: sourceRevision, scummweb: backboneRevision };
          await writeFile(path.join(directory, manifestName), JSON.stringify(run, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
          if (auto && !Array.isArray(report.calls)) await record(null);
        }
        const params = request.params;
        await write({ type: 'mcp_request', method: request.method, params });
        if (cancelled.has(request.id)) throw new Error('Request was cancelled before dispatch');
        inFlight.add(request.id);
        result = await engine.call(name, start ? { ...parameters, game } : parameters, run)
          .catch(() => ({ isError: true, content: [{ type: 'text', text: '{"error":"Headless request failed"}' }] }));
        if (start && !result.isError) run.mechanics_session_id = engine.status().sessionId;
        result = { isError: false, ...result };
        if (name === 'status' && !result.isError) {
          result = { ...result, content: result.content.map(block => {
            if (block.type !== 'text') return block;
            return { ...block, text: JSON.stringify({ ...JSON.parse(block.text), scummbench: metadata() }) };
          }) };
        }
        await write({ type: 'mcp', method: request.method, params, result });
        if (start && !reuse && result.isError) await finishRun('start_failed');
        if (name === 'session' && parameters.operation === 'close' && !result.isError) await finishRun('session_closed');
      } else {
        send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unsupported MCP method' } }); return;
      }
      send({ jsonrpc: '2.0', id: request.id, result });
    } catch {
      if (request.method === 'tools/call') await write({ type: 'mcp_error' }).catch(() => {});
      send({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'ScummBench gateway failed; direct backend fallback is disabled.' } });
    } finally {
      inFlight.delete(request.id); cancelled.delete(request.id);
    }
  };
  let lifecycle = Promise.resolve();
  input.on('line', line => {
    let request;
    try { request = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); return; }
    const sessionChange = request.method === 'tools/call' && request.params?.name === 'session'
      && ['start', 'close'].includes(request.params.arguments?.operation);
    const response = request.method === 'notifications/cancelled' ? handle(request) : lifecycle.then(() => handle(request));
    if (sessionChange) lifecycle = response.catch(() => {});
    const operation = response.catch(() => close('gateway_failed', 1)).finally(() => operations.delete(operation));
    operations.add(operation);
  });
  await new Promise(resolve => input.once('close', resolve));
  await Promise.allSettled([...operations]);
  await close('client_disconnected');
}
