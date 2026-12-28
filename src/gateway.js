import { createInterface } from 'node:readline';
import { mkdir, appendFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { claim, unfinished, runStore, restoreAccounting } from './recovery.js';
import { root, json, requireThat, digest } from './contracts.js';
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
  const archives = process.env.SCUMMBENCH_LIBRARY ?? games;
  if (![games, archives, playerDir, dataDir].every(value => value === undefined || path.isAbsolute(value)))
    throw new SetupError('Use absolute paths for games, player and data directories.');
  if (condition !== undefined && (!condition || !dataDir))
    throw new SetupError('A private stop condition requires an isolated --data-dir.');
  return { backbone, playerDir, games, archives, dataDir, condition };
}

export async function serve(argv) {
  const { backbone, playerDir, games, archives, dataDir, condition } = await prepareGateway(argv);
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
  const store = runStore();
  const manifestName = 'mcp-run.json';
  const binding = digest(JSON.stringify([backbone.directory, games, dataDir, playerDir, condition, ...(archives === games ? [] : [archives])]));
  const engine = await headlessBackend({ directory: backbone.directory, games, archives, condition,
    dataDir: dataDir ?? path.join(store, '.profile'), revision: backboneRevision });
  const version = (await json(path.join(root, 'package.json'))).version;
  let run, finishingRun, tail = Promise.resolve(), closing = false;
  const write = event => {
    if (!run || run.status !== 'in_progress') return Promise.resolve();
    const selected = run;
    tail = tail.then(async () => {
      // Clips are derived on demand. Keep their digest and timing in the
      // private audit log without persisting an unbounded second recording.
      const normalized = structuredClone(event);
      if (event.params?.name === 'observe') {
        for (const { resource } of normalized.result?.content ?? []) {
          if (resource?.mimeType !== 'video/mp4') continue;
          resource.sha256 = digest(Buffer.from(resource.blob, 'base64'));
          delete resource.blob;
        }
      }
      if (normalized.result?.content) normalized.result.content = await archiveContent(normalized.result.content, selected.directory);
      const row = { timestamp: new Date().toISOString(), ...normalized };
      await appendFile(path.join(selected.directory, 'mcp.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600, flush: true });
      if (event.type === 'mcp_request' && event.method === 'tools/call') selected.usage.tool_calls++;
      if ((event.type === 'mcp' && event.result?.isError) || event.type === 'mcp_error') selected.usage.tool_errors++;
    });
    return tail;
  };
  // The launcher attaches the delta to the command it funded. Consume it before
  // dispatch, without forwarding accounting or host metadata to game controls.
  const record = (calls, cursor) => {
    const cumulative_usd = meter.add(calls ?? undefined);
    engine.usage({ calls, cumulative_usd });
    return write({ type: 'model_usage', calls, batch: ++batches, cumulative_usd, ...cursor });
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
    // Commit the cursor and the last charge together. If a crash splits a
    // multi-row report, restoring its partial prefix must stay unpriced.
    const checkpoint = { sequence, cursor: playerDir ? report.cursor : undefined };
    if (!calls.length) return write({ type: 'usage_cursor', ...checkpoint });
    for (let i = 0; i < calls.length; i += 256)
      record(calls.slice(i, i + 256), i + 256 >= calls.length ? checkpoint : { partial: true });
    return tail;
  };
  const saveManifest = async (selected, reason, status = 'stopped') => {
    Object.assign(selected, { status, reason, finished_at: new Date().toISOString() });
    if (player) selected.model_usage = interactiveSummary(meter, selected, reason);
    const temporary = path.join(selected.directory, '.run-' + randomUUID());
    try {
      await writeFile(temporary, JSON.stringify(selected, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      await rename(temporary, path.join(selected.directory, manifestName));
    } finally { await rm(temporary, { force: true }); }
  };
  const finishRun = async reason => {
    if (!run) return finishingRun;
    const selected = run;
    run = undefined;
    finishingRun = (async () => {
      if (selected.status === 'in_progress') await tail;
      await engine.finish();
      if (selected.status === 'in_progress') await saveManifest(selected, reason);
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
    await lifecycle;
    try {
      if (run?.status === 'in_progress' && engine.status().phase === 'ready') {
        await tail;
        await engine.suspend();
        run = undefined;
      } else await finishRun(reason);
    }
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
        // A failed evidence writer must block later input. Sealed sessions
        // support only reads and cleanup, even if finalization failed.
        if (run?.status === 'in_progress') await tail;
        const { name, arguments: parameters = {} } = request.params ?? {};
        const start = name === 'session' && parameters.operation === 'start';
        if (name === 'session' && parameters.operation === 'resume') {
          requireThat(!run, 'Already playing');
          const saved = await unfinished(parameters.run_id, parameters.previous_session_id);
          const owner = playerDir ? await checkoutPlayer() : declared;
          requireThat(saved.binding === binding && JSON.stringify(owner) === JSON.stringify(saved.agent ?? null)
            && saved.scummbench.commit_id === sourceRevision.commit_id && saved.scummweb.commit_id === backboneRevision.commit_id,
          'Recovery requires the original profile and checkouts');
          await claim(saved.directory);
          const latest = await json(path.join(saved.directory, manifestName));
          requireThat(latest.status === 'in_progress' && latest.run_id === saved.run_id, 'Run already closed');
          if (owner) meter = createMeter(saved.prices);
          const accounting = await restoreAccounting(saved, meter);
          ({ batches, sequence } = accounting);
          await engine.resume(saved);
          player = owner;
          run = saved;
          if (engine.terminalPending) await engine.finalizeTrial(tail, () => saveManifest(run, 'terminal'));
          send({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text',
            text: JSON.stringify(engine.status()) }], accounting } });
          return;
        }
        if (!followup && run?.status === 'in_progress' && run.usage_reporting) await consume(report);
        const current = start && run ? engine.status() : null;
        const game = parameters.game ?? current?.game ?? 'flight-of-the-amazon-queen';
        const scope = parameters.run_id ?? current?.runId;
        if (current) {
          requireThat(current.sessionId === run.mechanics_session_id && current.game === game && current.runId === scope,
            'Close the current session before switching games or run scopes');
          requireThat(!parameters.restart || !condition, 'A private trial requires a fresh connection');
        }
        const reuse = current && !parameters.restart;
        let baseline;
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
          await claim(directory);
          run = { run_scope: scope ?? randomUUID(), mechanics_session_id: randomUUID(), binding,
            profile: dataDir && path.basename(dataDir), initial_sequence: auto ? report.sequence : undefined,
            initial_cursor: auto && playerDir ? report.cursor : undefined, schema_version: 1, kind: 'interactive_mcp', runtime: 'headless', input_version: 2, run_id: runId, directory,
            game_id: game, started_at: new Date().toISOString(),
            status: 'in_progress', official_eligible: false, track: 'unspecified', results_owner: 'scummbench',
            usage: { tool_calls: 0, tool_errors: 0, observations: 0, submitted_actions: 0 },
            ...(auto && { usage_reporting: { mode: 'automatic', provider: 'openai',
              prices: prices ? 'local' : 'https://developers.openai.com/api/docs/pricing', default_tier: 'standard' } }),
            ...(player && { agent: player, prices: rates, category: 'full-game' }),
            scummbench: sourceRevision, scummweb: backboneRevision };
          await writeFile(path.join(directory, manifestName), JSON.stringify(run, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
          if (auto) {
            const valid = Array.isArray(report.calls);
            if (!valid) await record(null);
            baseline = valid ? { calls: [], cumulative_usd: 0 } : { calls: null, cumulative_usd: null };
          }
        }
        const params = request.params;
        await write({ type: 'mcp_request', method: request.method, params });
        if (cancelled.has(request.id)) throw new Error('Request was cancelled before dispatch');
        // Cancelling a status or recovery read must leave the game intact.
        if (start || name === 'act') inFlight.add(request.id);
        result = await engine.call(name, start ? { ...parameters, game, run_id: scope } : parameters, run, baseline)
          .catch(() => ({ isError: true, content: [{ type: 'text', text: '{"error":"Headless request failed"}' }] }));
        inFlight.delete(request.id);
        if (start && !result.isError) requireThat(run.mechanics_session_id === engine.status().sessionId, 'Session changed');
        result = { isError: false, ...result };
        if (name === 'status' && !result.isError) {
          result = { ...result, content: result.content.map(block => {
            if (block.type !== 'text') return block;
            return { ...block, text: JSON.stringify({ ...JSON.parse(block.text), scummbench: metadata() }) };
          }) };
        }
        const journal = write({ type: 'mcp', method: request.method, params, result });
        if (engine.terminalPending) {
          try {
            await engine.finalizeTrial(journal, () => saveManifest(run, 'terminal'));
          } catch {
            await saveManifest(run, 'finalization_failed', 'incomplete');
            const report = { error: 'Terminal evidence incomplete. Check status and recover the turn. Do not replay.' };
            result = { isError: true, gestureError: report, content: [{ type: 'text', text: JSON.stringify(report) }] };
          }
        } else await journal;
        if (start && !reuse && result.isError) await finishRun('start_failed');
        if (name === 'session' && parameters.operation === 'close') {
          if (!result.isError) await finishRun('session_closed');
          else if (run && engine.status().phase === 'idle') {
            // The engine was released even though export failed. Do not
            // leave a resumable manifest pointing at a closed session.
            await saveManifest(run, 'recording_failed', 'incomplete');
            run = undefined;
            result.recordingFailed = true;
          }
        }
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
    // Serialize journal writes and lifecycle changes, even after a caller times out.
    const response = request.method === 'notifications/cancelled' ? handle(request) : lifecycle.then(() => handle(request));
    if (request.method === 'tools/call') lifecycle = response.catch(() => {});
    const operation = response.catch(() => close('gateway_failed', 1)).finally(() => operations.delete(operation));
    operations.add(operation);
  });
  await new Promise(resolve => input.once('close', resolve));
  await Promise.allSettled([...operations]);
  await close('client_disconnected');
}
