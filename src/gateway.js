import { createInterface } from 'node:readline';
import { mkdir, appendFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { McpClient, cleanEnv, textResult } from './process.js';
import { root, json, requireThat } from './contracts.js';
import { archiveContent } from './runner.js';
import { gitRevision } from './backend.js';
import { resolveBackbone } from './backbone.js';
import { liveRun } from './live-run.js';
import { runtimeDescriptor, captureProgress, nativeReader } from './results-capture.js';
import { requestResultsPublication } from './results-publication.js';
import { createMeter, validateUsage, interactiveSummary } from './meter.js';
import { openaiPrices } from './openai-prices.js';
import { playerPrices } from './local-run.js';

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

const usageTool = {
  name: 'benchmark_usage',
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  description: 'Manual reporting only. Skip when usage is collected automatically. Send sequential batches starting at 1.',
  inputSchema: { type: 'object', properties: {
    run_id: { type: 'string' }, batch: { type: 'integer', minimum: 1 },
    calls: { type: 'array', maxItems: 256, items: { type: 'object', properties: {
      model: { type: 'string' }, service_tier: { enum: ['standard', 'priority', 'unknown'] },
      input_tokens: { type: 'integer' }, cached_input_tokens: { type: 'integer' }, output_tokens: { type: 'integer' },
    }, required: ['model', 'input_tokens', 'cached_input_tokens', 'output_tokens'], additionalProperties: false } },
  }, required: ['run_id', 'batch', 'calls'], additionalProperties: false },
};

// Interactive gateway: ScummWEB mechanics, with ScummBench-owned
// evidence. It makes no controlled-task or success-rate claim for free play.
export async function prepareGateway(argv) {
  const separator = argv.indexOf('--');
  const { values } = parseArgs({ args: separator < 0 ? argv : argv.slice(0, separator), options: {
    scummweb: { type: 'string' }, 'player-dir': { type: 'string' },
  } });
  const backbone = await resolveBackbone(values.scummweb);
  const args = separator < 0 ? [] : argv.slice(separator + 1);
  const playerDir = values['player-dir'];
  if (playerDir !== undefined) requireThat(path.isAbsolute(playerDir), 'Absolute player checkout required');
  return { backbone, args, playerDir };
}

export async function serve(argv, { supervised = false } = {}) {
  const { backbone, args, playerDir } = await prepareGateway(argv);
  const sourceRevision = gitRevision(root), backboneRevision = gitRevision(backbone.directory);
  const dataDirectoryIndex = args.indexOf('--data-dir');
  const nativeStore = dataDirectoryIndex >= 0 ? path.resolve(args[dataDirectoryIndex + 1])
    : path.join(backbone.directory, '.runs/agent-backbone/instances');
  if (args.includes('--import-only')) {
    const child = spawn(process.execPath, [backbone.server, ...args],
      { cwd: process.cwd(), env: { ...cleanEnv(), SCUMMBENCH_MANAGED: '1' }, stdio: 'inherit' });
    process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve(code ?? 1)); });
    return;
  }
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
  const client = new McpClient(process.execPath, [backbone.server, ...args],
    { cwd: process.cwd(), env: { SCUMMBENCH_MANAGED: '1' }, detached: !supervised && process.platform !== 'win32' });
  const version = (await json(path.join(root, 'package.json'))).version;
  let run, live, finishingRun, tail = Promise.resolve(), closing = false;
  const write = (event, request) => {
    if (!run) return Promise.resolve();
    const selected = run, tracker = live;
    tail = tail.then(async () => {
      const normalized = structuredClone(event);
      if (normalized.result?.content) normalized.result.content = await archiveContent(normalized.result.content, selected.directory);
      const row = { timestamp: new Date().toISOString(), ...normalized };
      await appendFile(path.join(selected.directory, 'trajectory.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
      tracker?.record(row, request);
      if (event.type === 'mcp_request' && event.method === 'tools/call') {
        selected.usage.tool_calls++;
        if (event.params?.name === 'observe') selected.usage.observations++;
        if (event.params?.name === 'act' && Array.isArray(event.params.arguments?.actions)) {
          selected.usage.submitted_actions += event.params.arguments.actions.length;
        }
      }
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
    const selected = run, tracker = live;
    live = undefined;
    if (player) selected.model_usage = interactiveSummary(meter, selected, reason);
    run = undefined;
    finishingRun = (async () => {
      await tail;
      const progress_capture = await captureProgress(selected.directory, selected.native_progress_source);
      const { native_progress_source, ...manifest } = selected;
      const temporary = path.join(selected.directory, '.run-' + randomUUID());
      await writeFile(temporary, JSON.stringify({ ...manifest, progress_capture, status: 'stopped', reason,
        finished_at: new Date().toISOString() }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temporary, path.join(selected.directory, 'run.json'));
    })().finally(() => tracker?.stop()).then(() => requestResultsPublication());
    return finishingRun;
  };
  const metadata = () => ({ mediated: true, version, source_revision: sourceRevision,
    backbone_directory: backbone.directory, ...(player && (!playerDir || run) && { agent: player }),
    run_id: run?.run_id ?? null, run_directory: run?.directory ?? null, results_owner: 'scummbench' });
  const send = value => process.stdout.write(JSON.stringify(value) + '\n');
  const close = async (reason, code = 0) => {
    if (closing) return;
    closing = true;
    try { await finishRun(reason); await client.close(); }
    catch { code = 1; }
    process.exitCode = code;
    input.close(); process.stdin.destroy();
  };
  const handshake = await client.connect().catch(async error => { await client.close(); throw error; });
  const input = createInterface({ input: process.stdin });
  const operations = new Set();
  const inFlight = new Map(), cancelled = new Set();
  client.process.closed.then(() => close('backend_closed', client.process.exitCode ?? 1));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void close(signal); });
  const handle = async request => {
    const correlation = {};
    if (request.method === 'notifications/cancelled') {
      const id = request.params?.requestId;
      if (inFlight.has(id)) client.cancel(inFlight.get(id));
      else cancelled.add(id);
      await write({ type: 'mcp_cancellation', request_id: id });
      return;
    }
    if (request.id === undefined) return;
    const meta = request.params?._meta;
    const report = meta?.['scummbench.dev/usage'];
    if (report !== undefined) {
      delete meta['scummbench.dev/usage'];
      if (!Object.keys(meta).length) delete request.params._meta;
    }
    try {
      let result;
      if (request.method === 'initialize') result = { ...handshake,
        instructions: `${handshake.instructions ?? ''} All gameplay is mediated and recorded by ScummBench. Require status.scummbench.mediated=true.` };
      else if (request.method === 'ping') result = {};
      else if ((playerDir || player) && request.method === 'tools/list') {
        result = await client.request(request.method, request.params);
        requireThat(!result.tools.some(tool => tool.name === usageTool.name), 'Conflicting usage tool');
        result.tools.push(usageTool);
      } else if ((playerDir || player) && request.method === 'tools/call' && request.params?.name === usageTool.name) {
        const { run_id, batch, calls } = request.params.arguments;
        requireThat(run && !run.usage_reporting && run_id === run.run_id && Array.isArray(calls) && batch === batches + 1, 'Expected next usage batch');
        await record(calls);
        result = { content: [{ type: 'text', text: JSON.stringify({ accepted: batch }) }] };
      } else if (['tools/list', 'tools/call'].includes(request.method)) {
        await tail; // A failed evidence writer must block later game inputs.
        const { name, arguments: parameters = {} } = request.params ?? {};
        const start = request.method === 'tools/call' && name === 'session' && parameters.operation === 'start';
        if (run?.usage_reporting && request.method === 'tools/call') await consume(report);
        const game = parameters.game ?? 'flight-of-the-amazon-queen';
        // ScummWEB reuses the active session on a repeated start. Keep its
        // original run ID, evidence and meter until an actual restart.
        let reuse = false;
        if (start && run && !parameters.restart && run.game_id === game) {
          const status = textResult(await client.call('status'));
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
          run = { schema_version: 1, kind: 'interactive_mcp', run_id: runId, directory,
            game_id: game, started_at: new Date().toISOString(),
            status: 'in_progress', official_eligible: false, track: 'unspecified', results_owner: 'scummbench',
            usage: { tool_calls: 0, tool_errors: 0, observations: 0, submitted_actions: 0 },
            ...(auto && { usage_reporting: { mode: 'automatic', provider: 'openai',
              prices: prices ? 'local' : 'https://developers.openai.com/api/docs/pricing', default_tier: 'standard' } }),
            ...(player && { agent: player, prices: rates, category: 'full-game', launch_mode: parameters.mode ?? 'skip_intro' }),
            scummbench: sourceRevision, scummweb: backboneRevision };
          await writeFile(path.join(directory, 'run.json'), JSON.stringify(run, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
          const active = run, readNative = nativeReader();
          live = liveRun(directory, { kind: 'interactive_mcp', run_id: runId, game, started_at: run.started_at,
            label: player?.label, agent_version: player?.version },
            () => readNative(active.native_progress_source));
          if (auto && !Array.isArray(report.calls)) await record(null);
        }
        await write({ type: 'mcp_request', method: request.method, params: request.params }, correlation);
        if (cancelled.has(request.id)) throw new Error('Request was cancelled before dispatch');
        result = await client.request(request.method, request.params, 60000, id => inFlight.set(request.id, id));
        if (run && request.method === 'tools/call') {
          const descriptor = runtimeDescriptor(result, run.game_id, nativeStore);
          if (descriptor) {
            run.native_progress_source = descriptor;
            run.mechanics_session_id = descriptor.session_id;
            if (start || name === 'status') {
              try { live?.setViewer(textResult(result), descriptor.session_id); } catch { /* Optional spectator. */ }
            }
          }
        }
        if (request.method === 'tools/call') result = { isError: false, ...result };
        if (request.method === 'tools/call' && name === 'status' && !result.isError) {
          result = { ...result, content: result.content.map(block => {
            if (block.type !== 'text') return block;
            return { ...block, text: JSON.stringify({ ...JSON.parse(block.text), scummbench: metadata() }) };
          }) };
        }
        await write({ type: 'mcp', method: request.method, params: request.params, result }, correlation);
        if (start || name === 'act') live?.refresh();
        if (start && !reuse && result.isError) await finishRun('start_failed');
        if (request.method === 'tools/call' && name === 'session' && parameters.operation === 'close' && !result.isError) await finishRun('session_closed');
      } else {
        send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unsupported MCP method' } }); return;
      }
      send({ jsonrpc: '2.0', id: request.id, result });
    } catch {
      if (request.method === 'tools/call') await write({ type: 'mcp_error' }, correlation).catch(() => {});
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
