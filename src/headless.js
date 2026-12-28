import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveHeadless } from './backbone.js';
import { gitRevision } from './backend.js';
import { digest, requireThat, root, validateDecision, visibleTask } from './contracts.js';
import { resolveAgent, SetupError } from './local-run.js';
import { LineProcess, TimeoutError } from './process.js';
import { headlessLive } from './headless-live.js';
import { archiveContent } from './runner.js';

const now = () => performance.now();
const save = (directory, name, value) => writeFile(path.join(directory, name),
  JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });

async function play(pool, game, directory, { agent, turns, responseMs, warmup, signal, replayJobs }, offset) {
  const started = now();
  const result = { id: randomUUID(), started: new Date().toISOString(), game, directory: path.basename(directory),
    start_ms: started - offset, verified: false, recording: 'recording', decisions: 0, actions: 0, agent_ms: 0,
    step_ms: 0, capture_ms: 0, archive_ms: 0 };
  let session, player, replay, live, phase = 'setup';
  const frames = [];
  const record = row => appendFile(path.join(directory, 'trajectory.jsonl'),
    JSON.stringify({ at_ms: now() - offset, ...row }) + '\n', { mode: 0o600, flush: Boolean(row.blocks) });
  const cancel = () => player?.fail(Error('Cancelled'));
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await mkdir(directory, { mode: 0o700 });
    await mkdir(path.join(directory, 'screenshots'), { mode: 0o700 });
    live = headlessLive(directory, agent.label, result);
    phase = 'startup';
    session = await pool.start(game, warmup, signal, false, [], { history: live.capturing });
    const { width, height } = session.first;
    const task = { id: game + '.headless.v1', game, track: 'closed-book',
      objective: 'Explore the game and make visible progress.', observation: { width, height },
      actions: ['click', 'move', 'key', 'wait'],
      budgets: { decisions: turns, primitive_actions: 32 * turns, response_ms: responseMs } };
    const observe = async frame => {
      requireThat(frame.width === width && frame.height === height, 'Surface changed');
      await live.capture(session, frame);
      live.observe(frame.png);
      live.progress(frame.story);
      const start = now();
      const content = [{ type: 'image', mimeType: 'image/png', data: Buffer.from(frame.png).toString('base64') }];
      const [image] = await archiveContent(content, directory);
      frames.push({ tick: frame.tick, sha256: image.sha256 });
      await record({ type: 'observation', tick: frame.tick, image, capture_ms: frame.captureMs, pointer: frame.pointer,
        ...(frame.blocks?.length && { blocks: frame.blocks }) });
      if (frame.blocks?.length) {
        result.recording_blocks = (result.recording_blocks ?? 0) + frame.blocks.length;
        result.recording_tick = frame.tick;
      }
      if (frame.traceFailed) result.recording = 'degraded';
      result.archive_ms += now() - start;
      return content;
    };
    let content = await observe(session.first);
    result.startup_ms = now() - started;
    phase = 'player';
    signal.throwIfAborted();
    player = new LineProcess(agent.command, agent.args, { cwd: agent.cwd, maxBytes: 1024 * 1024, maxQueue: 1 });
    let previousReply;
    result.steady_agent_ms = result.between_turns_ms = 0;
    for (let turn = 0; turn < turns; turn++) {
      phase = 'player';
      signal.throwIfAborted();
      requireThat(!player.lines.length, 'Unsolicited response');
      const sent = now();
      if (turn) result.between_turns_ms += sent - previousReply;
      player.send({ schema_version: 1, type: turn ? 'observation' : 'start',
        ...(!turn && { task: visibleTask(task) }), content,
        remaining: { decisions: turns - turn, primitive_actions: task.budgets.primitive_actions - result.actions } });
      const line = await player.line(responseMs);
      previousReply = now();
      const agentMs = previousReply - sent;
      if (turn) result.steady_agent_ms += agentMs;
      requireThat(!player.lines.length, 'Unsolicited response');
      const decision = validateDecision(JSON.parse(line), task);
      requireThat(!decision.actions?.some(a => a.type === 'key' && ['Shift', 'Alt', 'Control'].includes(a.key)),
        'Modifier keys are unavailable in headless mode');
      result.decisions++;
      result.agent_ms += agentMs;
      await record({ type: 'decision', turn: turn + 1, sent_ms: sent - offset, agent_ms: agentMs, decision });
      if (decision.type === 'finish') break;
      if (decision.type === 'observe') continue; // Same frozen surface.
      const preview = live.submit(decision.actions, result.actions, result.decisions);
      result.actions += decision.actions.length;
      phase = 'step';
      const begin = now();
      const frame = await session.act(decision.actions, preview);
      const stepMs = now() - begin;
      result.step_ms += stepMs;
      result.capture_ms += frame.captureMs;
      await record({ type: 'step', turn: turn + 1, step_ms: stepMs });
      content = await observe(frame);
    }
    phase = 'finalize';
    result.recording = 'finalizing';
    live.closing();
    const recording = await session.finish();
    requireThat(!recording.input.error, 'Incomplete native recording');
    await session.close();
    session = null;
    await player.close();
    player = null;
    const file = path.join(directory, 'recording.json');
    const bytes = Buffer.from(JSON.stringify(recording) + '\n');
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
    result.recording = 'ready';
    result.game_ms = recording.elapsed;
    live.indexTimes(recording);
    result.native_events = recording.input.eventCount ?? recording.input.events.length;
    result.images = frames.length;
    result.unique_images = new Set(frames.map(f => f.sha256)).size;
    signal.throwIfAborted();
    if (replayJobs) replay = { file, hash: digest(bytes), frames };
  } catch (error) {
    if (result.recording !== 'ready') result.recording = 'failed';
    result.failure = signal.aborted ? 'cancelled' : error instanceof TimeoutError ? 'agent_timeout' : phase;
  } finally {
    signal.removeEventListener('abort', cancel);
    try { await Promise.all([player?.close(), session?.close()]); }
    finally {
      result.gameplay_ms = result.wall_ms = now() - started;
      await live?.stop();
    }
  }
  return { result, replay };
}

// Only small descriptors wait in memory. Load the saved recording when
// a slot becomes available. ScummWEB creates a fresh worker per verification.
function replayQueue(pool, limit, signal, offset) {
  const waiting = [];
  let active = 0, peak = 0, backlog = 0;
  let drained;
  async function verify({ result, replay }) {
    const begin = now();
    result.replay_start_ms = begin - offset;
    result.queue_ms = result.replay_start_ms - (result.start_ms + result.gameplay_ms);
    try {
      signal.throwIfAborted();
      const bytes = await readFile(replay.file, { signal });
      requireThat(digest(bytes) === replay.hash, 'Recording changed');
      await pool.verify(JSON.parse(bytes), replay.frames, signal);
      signal.throwIfAborted();
      result.verified = true;
    } catch {
      result.failure = signal.aborted ? 'cancelled' : 'replay';
    } finally {
      const end = now();
      result.replay_ms = end - begin;
      result.wall_ms = end - offset - result.start_ms;
    }
  }
  function pump() {
    while (active < limit && waiting.length) {
      peak = Math.max(peak, ++active);
      verify(waiting.shift()).finally(() => {
        active--;
        pump();
      });
    }
    if (!active) drained?.();
  }
  return {
    add(job) {
      waiting.push(job);
      pump();
      backlog = Math.max(backlog, waiting.length);
    },
    async drain() {
      if (active) await new Promise(resolve => { drained = resolve; });
      return { peak_replays: peak, peak_queued: backlog };
    }
  };
}

// This development path has no evaluator, score registration or publication.
export async function runHeadless(options) {
  const { games, jobs, replayJobs = 0, output, createPool, signal, agent, provenance } = options;
  requireThat(Number.isSafeInteger(replayJobs) && replayJobs >= 0 && replayJobs <= 8, 'Invalid replay concurrency');
  const start = now();
  await mkdir(output, { mode: 0o700 });
  const pool = await createPool();
  const setupMs = now() - start;
  const runs = [];
  const replays = replayJobs ? replayQueue(pool, replayJobs, signal, start) : null;
  let next = 0;
  async function lane() {
    while (next < games.length && !signal.aborted) {
      const index = next++;
      const directory = String(index + 1).padStart(3, '0');
      const job = await play(pool, games[index], path.join(output, directory), options, start);
      runs[index] = job.result;
      if (job.replay) replays.add(job);
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, games.length) }, lane));
  const gameplayMs = now() - start;
  const replayStats = replays ? await replays.drain() : { peak_replays: 0, peak_queued: 0 };
  const wallMs = replays ? now() - start : gameplayMs;
  // Compare complete response-to-response cycles only. First replies can
  // include process startup. A terminal step has no subsequent request.
  const completed = runs.filter(r => !r.failure && (!replays || r.verified));
  const sum = field => completed.reduce((total, r) => total + r[field], 0);
  const waiting = sum('steady_agent_ms');
  const cycles = waiting + sum('between_turns_ms');
  const summary = { schema_version: 1, mode: 'headless-development', official_eligible: false,
    agent: agent.label, provenance, jobs, games, turns: options.turns, warmup_ms: options.warmup,
    response_ms: options.responseMs, setup_ms: setupMs, wall_ms: wallMs,
    replay_jobs: replayJobs, ...replayStats, gameplay_ms: gameplayMs, drain_ms: wallMs - gameplayMs,
    completed: completed.length, verified: runs.filter(r => r.verified).length,
    steady_agent_fraction: cycles ? waiting / cycles : null, runs };
  await save(output, 'summary.json', summary);
  return summary;
}

// V8 can keep optimizing large game plugins long after the final worker
// exits. Select the baseline Wasm compiler at process startup for this CLI
// only. The standalone runner, MCP server and player processes stay unchanged.
export async function headlessCommand(args) {
  if (!process.execArgv.includes('--liftoff-only')) {
    const child = spawn(process.execPath, [...process.execArgv, '--liftoff-only',
      process.argv[1], 'headless', ...args], { stdio: 'inherit' });
    const interrupt = () => child.kill('SIGINT');
    const terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    try {
      const [code, signal] = await once(child, 'exit');
      process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143);
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    }
    return;
  }

  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: { games: string, game: { ...string, multiple: true },
    agent: string, scummweb: string, out: string, jobs: string, 'replay-jobs': string, turns: string, 'response-ms': string, 'warmup-ms': string } });
  const limit = (name, fallback, min, max) => {
    const n = Number(values[name] ?? fallback);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new SetupError('Invalid --' + name);
    return n;
  };
  if (!values.games || !values.agent || !values.game?.length || values.game.length > 256 ||
      values.game.some(game => !/^[a-zA-Z0-9_-]{1,100}$/.test(game)))
    throw new SetupError('Headless requires --games DIR, --agent NAME|PATH and one or more --game TARGET.');
  const { directory } = await resolveHeadless(values.scummweb);
  const { agentConfig } = await resolveAgent(values.agent, undefined, false);
  const output = values.out ? path.resolve(values.out) : path.resolve(process.env.SCUMMBENCH_RUNS_DIR ?? path.join(root, 'runs'), 'headless-' + randomUUID());
  await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
  const { createHeadlessPool } = await import(pathToFileURL(path.join(directory, 'agent-backbone/src/headless.js')))
    .catch(() => { throw new SetupError('Select a ScummWEB checkout with the headless backbone and input-enabled runtime.'); });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const result = await runHeadless({ games: values.game, output, agent: agentConfig, signal: controller.signal,
      jobs: limit('jobs', 2, 1, 8), replayJobs: limit('replay-jobs', 0, 0, 8),
      turns: limit('turns', 10, 1, 500),
      warmup: limit('warmup-ms', 3000, 0, 30000), responseMs: limit('response-ms', 120000, 1, 600000),
      provenance: { scummbench: gitRevision(root), scummweb: gitRevision(directory) },
      createPool: () => createHeadlessPool(path.resolve(values.games)) });
    console.log(JSON.stringify({ output, ...result }, null, 2));
    if (result.completed !== values.game.length || controller.signal.aborted) process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
