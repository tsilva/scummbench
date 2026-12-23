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
  const { createHeadlessPool, inputCapabilities, inputProfile, planGestures } = await import(pathToFileURL(path.join(directory, 'agent-backbone/src/headless.js')));
  requireThat(typeof inputProfile === 'function' && typeof planGestures === 'function',
    'ScummWEB gesture protocol v2 is required');
  const installed = new Map((await readdir(games, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && Object.hasOwn(targets, entry.name))
    .map(({ name }) => [targets[name], name]));
  const sourceRevision = { ...revision, repository: 'scummweb' };
  let pool, active, loading;
  const status = () => ({ phase: !active ? 'idle' : active.failed ? 'error' : active.trial?.ended ? 'ended' : 'ready',
    inputVersion: 2, viewerOpen: false, serverPid: process.pid, dataDir, sourceRevision, capabilities: inputCapabilities,
    ...(active && { controls: active.profile.controls, menu: active.profile.menu, menuOpen: Boolean(active.menu),
      sessionId: active.sessionId, runId: active.scope, game: active.game,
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
      Object.assign(current.manifest.usage, { game_ms: recording.elapsed, decisions: run.decisions, gestures: run.actions });
    } catch (error) { run.failure = 'recording'; throw error; }
    finally { await Promise.all([session.close(), live.stop(), current.trial?.close()]); }
  }
  async function checkpoint() {
    const { frame, live, dir, record } = active;
    const [saved] = await archiveContent([image(frame)], dir);
    await record({ type: 'observation', tick: frame.tick, image: saved });
    live.observe((active.overlay ?? frame).png);
  }
  async function start(args, manifest) {
    if (active) {
      requireThat(active.game === args.game && (!args.run_id || args.run_id === active.scope), 'Close the previous game');
      return;
    }
    const target = installed.get(args.game);
    requireThat(target, 'Unknown headless edition');
    const profile = inputProfile(target);
    loading = new AbortController();
    let session;
    try {
      pool ??= await createHeadlessPool(games);
      session = await pool.start(target, profile.warmup, loading.signal, Boolean(condition), profile.startup);
    } finally { loading = undefined; }
    const dir = manifest.directory;
    const run = { id: manifest.run_id, game: target, directory: '001', started: manifest.started_at,
      verified: false, decisions: 0, actions: 0 };
    const live = headlessLive(dir, manifest.agent?.label ?? 'MCP', run);
    const record = row => appendFile(path.join(dir, 'trajectory.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
    active = { manifest, profile, game: args.game, scope: args.run_id ?? randomUUID(), sessionId: randomUUID(), session, dir, run, live, record, frame: session.first };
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
    const reject = (error, completed) => ({ isError: true, gestureError: { error, completed }, content: shots });
    let plans;
    try {
      plans = planGestures(run.game, actions, active.frame, active.menu);
    } catch (error) {
      return reject(/^Invalid action at index [0-9]+: /.test(error.message) ? error.message : 'Unsupported gesture', 0);
    }
    const timed = actions.map((action, i) => ({ ...action, duration: plans[i].ms }));
    const preview = live.submit(timed, run.actions, run.decisions + 1);
    let delivered = 0;
    let previewFailed = false;
    await trial?.begin(request_id, actions);
    try {
      for (const [index, action] of actions.entries()) {
        const plan = plans[index];
        if (action.type === 'screenshot') {
          shots.push(image(active.overlay ?? active.frame));
        } else if (action.mode === 'menu') {
          try { active.overlay = await session.menu(plan); }
          catch (error) {
            if (active.failed) throw error;
            // Only the disposable copy saw the press. Keep the live
            // session and any earlier successful gestures recoverable.
            previewFailed = true;
            break;
          }
          active.menu = action;
        } else {
          active.menu = active.overlay = undefined;
          if (plan.ms) {
            const frame = await session.act([plan], preview);
            requireThat(frame.width === session.first.width && frame.height === session.first.height, 'Game dimensions changed');
            active.frame = frame;
          }
        }
        delivered++;
        if (plan.ms && !active.menu) await trial?.sample(active.frame);
        if (trial?.ended) break;
      }
      if (!delivered) {
        live.observe(active.frame.png);
        return reject('Menu preview unavailable. The game is still parked.', 0);
      }
      if (actions[delivered - 1].type !== 'screenshot') shots.push(image(active.overlay ?? active.frame));
      await record({ type: 'decision', turn: ++run.decisions, decision: { type: 'act', actions: timed.slice(0, delivered) } });
      run.actions += delivered;
      await checkpoint();
      if (previewFailed) return reject('Menu preview unavailable. Earlier gestures completed.', delivered);
      if (trial?.ended) return { content: [text({ phase: 'ended' }), ...shots] };
      return { content: shots };
    } catch {
      // An unknown partial gesture cannot be resumed. Terminate only this
      // isolated engine, preserving the confirmed prefix for diagnosis.
      active.failed = true;
      await session.close();
      return reject('Game stopped during input. Do not replay the batch.', delivered);
    } finally { await trial?.end(actions, delivered, active.failed || previewFailed); }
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
      if (name === 'observe' && active) return { content: [image(active.overlay ?? active.frame)] };
      if (name === 'act') return act(args);
      throw Error('Unsupported operation');
    }
  };
}
