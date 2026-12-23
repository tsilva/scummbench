import { appendFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { startTrial } from './headless-trial.js';
import { headlessLive } from './headless-live.js';
import { archiveContent } from './runner.js';
import { requireThat } from './contracts.js';
import targets from './headless-targets.json' with { type: 'json' };

const text = data => ({ type: 'text', text: JSON.stringify(data) });
const image = frame => ({ type: 'image', mimeType: 'image/png', data: Buffer.from(frame.png).toString('base64') });

// Only the operator chooses the module and the games root. A player can
// select a listed edition, never an arbitrary path or a runtime binding.
export async function headlessBackend({ directory, games, dataDir, revision, condition }) {
  const { createHeadlessPool, inputCapabilities } = await import(pathToFileURL(path.join(directory, 'agent-backbone/src/headless.js')));
  const installed = new Map((await readdir(games, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && Object.hasOwn(targets, entry.name))
    .map(({ name }) => [targets[name], name]));
  const sourceRevision = { ...revision, repository: 'scummweb' };
  let pool, active, loading;
  const status = () => ({ phase: !active ? 'idle' : active.failed ? 'error' : active.trial?.ended ? 'ended' : 'ready',
    viewerOpen: false, serverPid: process.pid, dataDir, sourceRevision, capabilities: inputCapabilities,
    ...(active && { sessionId: active.sessionId, runId: active.scope, game: active.game,
      dimensions: { width: active.frame.width, height: active.frame.height } }) });
  async function finish() {
    const current = active;
    if (!current) return;
    active = undefined;
    const { session, live, run, dir } = current;
    try {
      if (current.failed) { run.failure = 'engine'; return; }
      const recording = await session.finish();
      await writeFile(path.join(dir, 'recording.json'), JSON.stringify(recording) + '\n', { flag: 'wx', mode: 0o600 });
      run.game_ms = recording.elapsed;
    } catch (error) { run.failure = 'recording'; throw error; }
    finally { await Promise.all([session.close(), live.stop(), current.trial?.close()]); }
  }
  async function checkpoint() {
    const { frame, live, dir, record } = active;
    const [saved] = await archiveContent([image(frame)], dir);
    await record({ type: 'observation', tick: frame.tick, image: saved });
    live.observe(frame.png);
  }
  async function start(args, manifest) {
    if (active) {
      requireThat(active.game === args.game && (!args.run_id || args.run_id === active.scope), 'Close the previous game');
      return;
    }
    const target = installed.get(args.game);
    requireThat(target, 'Unknown headless edition');
    loading = new AbortController();
    let session;
    try {
      pool ??= await createHeadlessPool(games);
      session = await pool.start(target, 3000, loading.signal, Boolean(condition));
    } finally { loading = undefined; }
    const dir = manifest.directory;
    const run = { id: manifest.run_id, game: target, directory: '001', started: manifest.started_at,
      verified: false, decisions: 0, actions: 0 };
    const live = headlessLive(dir, manifest.agent?.label ?? 'MCP', run);
    const record = row => appendFile(path.join(dir, 'trajectory.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
    active = { game: args.game, scope: args.run_id ?? randomUUID(), sessionId: randomUUID(), session, dir, run, live, record, frame: session.first };
    try {
      if (condition) {
        active.trial = await startTrial({ directory, dataDir, condition, sessionId: active.sessionId,
          game: active.game, target, sourceRevision });
        await active.trial.sample(active.frame);
      }
      await checkpoint();
    } catch (error) { active.failed = true; await finish(); throw error; }
  }
  async function act({ session_id, request_id, actions }) {
    requireThat(active && !active.failed && !active.trial?.ended && session_id === active.sessionId && active.run.decisions < 10000,
      'Expected an active headless session within the turn limit');
    const { session, run, live, record, trial } = active;
    const shots = [];
    const preview = live.submit(actions, run.actions);
    let delivered = 0;
    await trial?.begin(request_id, actions);
    // A screenshot reads the last boundary without advancing even one tick.
    // Split only at requested capture points, preserving the held input state.
    let pending = [];
    const advance = async () => {
      if (!pending.length) return;
      const frame = await session.act(pending, preview);
      requireThat(frame.width === session.first.width && frame.height === session.first.height, 'Game dimensions changed');
      active.frame = frame;
      await trial?.sample(frame);
      pending = [];
    };
    try {
      for (const action of actions) {
        if (action.type === 'screenshot') {
          await advance();
          shots.push(image(active.frame));
        } else if (action.type !== 'wait' || action.ms) pending.push(action);
        // A private trial may stop mid-batch. Keep the entire submission in
        // the audit log but only executed inputs on the replay timeline.
        if (trial) await advance();
        delivered++;
        if (trial?.ended) break;
      }
      await advance();
      await record({ type: 'decision', turn: ++run.decisions, decision: { type: 'act', actions: actions.slice(0, delivered) } });
      run.actions += delivered;
      await checkpoint();
      if (trial?.ended) return { content: [text({ phase: 'ended' }), ...shots] };
      return { content: [text({ steps: actions.map(() => ({})) }), ...shots] };
    } catch (error) { active.failed = true; throw error; }
    finally { await trial?.end(actions, delivered, active.failed); }
  }
  return {
    finish, status,
    cancel() {
      loading?.abort();
      if (active) { active.failed = true; void active.session.close(); }
    },
    async call(name, args, manifest) {
      if (name === 'list_games') return { content: [text({ games: [...installed.keys()].sort().map(slug => ({ slug, launchable: true })) })] };
      if (name === 'status') return { content: [text(status())] };
      if (name === 'session') {
        if (args.operation === 'start') await start(args, manifest);
        else if (args.operation === 'close') await finish();
        else throw Error('Unsupported session operation');
        return { content: [text(status())] };
      }
      if (name === 'observe' && active) return { content: [image(active.frame)] };
      if (name === 'act') return act(args);
      throw Error('Unsupported operation');
    }
  };
}
