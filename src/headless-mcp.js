import { link, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { startTrial } from './headless-trial.js';
import { observeHistory } from './observe.js';
import { headlessLive } from './headless-live.js';
import { actionLog } from './action-log.js';
import { requireThat } from './contracts.js';
import { installedGames, localTarget } from './local-library.js';

const text = data => ({ type: 'text', text: JSON.stringify(data) });
const image = frame => ({ type: 'image', mimeType: 'image/png', data: Buffer.from(frame.png).toString('base64') });

// Only the operator chooses the module and the games root. A player can
// select a listed edition, never an arbitrary path or a runtime binding.
export async function headlessBackend({ directory, games, archives = games, dataDir, revision, condition }) {
  const { createHeadlessPool, inputCapabilities, inputProfile, planGestures } = await import(pathToFileURL(path.join(directory, 'agent-backbone/src/headless.js')));
  requireThat(typeof inputProfile === 'function' && typeof planGestures === 'function',
    'ScummWEB gesture protocol v2 is required');
  const editions = () => installedGames(directory, games, archives);
  const sourceRevision = { ...revision, repository: 'scummweb' };
  let pool, poolRoot, active, loading;
  const status = () => ({ phase: !active ? 'idle' : active.failed ? 'error' : active.trial?.ended ? 'ended' : 'ready',
    inputVersion: 2, viewerOpen: false, serverPid: process.pid, dataDir, sourceRevision, capabilities: inputCapabilities,
    ...(active && { ...active.log.status(), controls: active.profile.controls, menu: active.profile.menu, menuOpen: Boolean(active.menu),
      history: active.sealed ? undefined : active.frame.history,
      sessionId: active.sessionId, runId: active.scope, game: active.game,
      dimensions: { width: active.frame.width, height: active.frame.height } }) });
  async function advance(state, action, plan, shots, preview) {
    if (action.type === 'screenshot') shots.push(image(state.overlay ?? state.frame));
    else if (action.mode === 'menu') {
      state.overlay = await state.session.menu(plan);
      state.menu = action;
    } else {
      if (plan.ms) {
        const frame = await state.session.act([plan], preview);
        requireThat(frame.width === state.session.first.width && frame.height === state.session.first.height, 'Game dimensions changed');
        state.frame = frame;
      }
      state.menu = state.overlay = undefined;
      return Boolean(plan.ms);
    }
    return false;
  }
  async function restore(state, reason, trial) {
    let actions, plans;
    const driver = {
      get frame() { return state.frame; },
      get overlay() { return state.overlay; },
      picture: () => image(state.overlay ?? state.frame),
      plan(batch) {
        actions = batch;
        // Invalid preflight submissions can be present, but may never
        // have any confirmed steps.
        try { plans = planGestures(state.run.game, batch, state.frame, state.menu); }
        catch { plans = undefined; }
      },
      async step(i, shots, duration) {
        requireThat(plans && plans[i].ms === duration, 'Gesture schedule changed');
        const advanced = await advance(state, actions[i], plans[i], shots);
        if (advanced) await trial?.sample(state.frame);
        return advanced;
      }
    };
    await state.log.replay(driver, reason);
  }
  async function replaceLost(current, reason = 'worker') {
    if (current.failed || (reason === 'worker' && (current.sealed || !current.session.lost))) return;
    await current.session.close();
    try {
      const { profile, run } = current;
      loading = new AbortController();
      const session = await pool.start(run.game, profile.warmup, loading.signal, condition ? { condition } : false, profile.startup, { history: true });
      Object.assign(current, { session, frame: session.first, menu: undefined, overlay: undefined });
      // The private parent evaluator survived. Only the new worker needs
      // to consume the historical samples.
      await restore(current, reason);
    } catch (error) {
      current.failed = true;
      await current.session.close();
      throw error;
    } finally { loading = undefined; }
  }
  async function capture(current) {
    const recording = await current.session.finish();
    requireThat(recording.tick === current.frame.tick, 'Recording ended on a different tick');
    current.log.verifyRecording(recording);
    return recording;
  }
  async function record(current) {
    const { run, dir } = current;
    try {
      if (current.failed) { run.failure = 'engine'; run.recording = 'failed'; return; }
      run.recording = 'finalizing';
      current.live.closing();
      let recording;
      try {
        recording = await capture(current);
      } catch {
        // A failed finish consumes the worker. Recreate it once, checking
        // every durable proof without issuing new turns or grading again.
        run.recording = 'recovering';
        run.recording_error = 'capture';
        const totals = { ...run }, usage = { ...current.usage };
        try {
          await replaceLost(current, 'recording');
          recording = await capture(current);
        } catch (error) {
          Object.assign(run, totals);
          Object.assign(current.usage, usage);
          run.recording_error = 'recovery';
          throw error;
        }
      }
      // Never expose a partial file or replace an earlier recording.
      const temp = path.join(dir, '.recording-' + randomUUID());
      try {
        await writeFile(temp, JSON.stringify(recording) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await link(temp, path.join(dir, 'recording.json'));
      } finally { await rm(temp, { force: true }); }
      await current.log.clock(recording.elapsed);
      current.live.indexTimes(recording);
      run.recording = run.recording_error ? 'recovered' : 'ready';
    } catch (error) {
      run.failure = 'recording';
      run.recording = 'failed';
      if (run.recording_error !== 'recovery') run.recording_error = 'storage';
      throw error;
    } finally { await current.session.close(); }
  }
  // Release the engine at the terminal tick. Keep the indexed journal and
  // spectator available for read-only recovery until the session closes.
  async function finalizeTrial(journal, saveManifest) {
    const current = active;
    requireThat(current?.trial?.ended && !current.sealed, 'No pending trial');
    current.sealed = true;
    try {
      await journal.catch(() => { current.failed = true; });
      await record(current);
      requireThat(!current.failed, 'Incomplete terminal evidence');
      requireThat(await current.live.finalize(), 'Missing final headless metadata');
      await saveManifest();
      await current.trial.commit();
    } catch (error) {
      current.failed = true;
      current.run.failure ??= 'evidence';
      await Promise.allSettled([current.live.finalize(), current.trial.incomplete()]);
      throw error;
    }
  }
  async function finish() {
    const current = active;
    if (!current) return;
    active = undefined;
    try {
      if (!current.sealed) await record(current);
    } finally { await Promise.all([current.live.stop(), current.log.close(), current.trial?.close()]); }
  }
  async function start(args, manifest, resume = false, baseline) {
    if (active) {
      requireThat(active.game === args.game && (!args.run_id || args.run_id === active.scope), 'Close the previous game');
      return;
    }
    const target = (await editions()).get(args.game);
    requireThat(target, 'Unknown headless edition');
    const profile = inputProfile(target);
    loading = new AbortController();
    let session;
    try {
      const source = localTarget.test(target) ? archives : games;
      if (poolRoot !== source) {
        pool = await createHeadlessPool(source);
        poolRoot = source;
      }
      session = await pool.start(target, profile.warmup, loading.signal, condition ? { condition } : false, profile.startup, { history: true });
    } finally { loading = undefined; }
    const dir = manifest.directory;
    const run = { id: manifest.run_id, game: target, ...(localTarget.test(target) && { slug: args.game }), directory: '001', started: manifest.started_at,
      verified: false, decisions: 0, actions: 0, recording: 'recording' };
    const live = headlessLive(dir, manifest.agent?.label ?? 'MCP', run, resume, profile.menuButton);
    let log;
    try { log = await actionLog(dir, run, manifest.usage, live, resume); }
    catch (error) { await Promise.all([session.close(), live.stop()]); throw error; }
    active = { profile, usage: manifest.usage, game: args.game, scope: manifest.run_scope ?? args.run_id ?? randomUUID(), sessionId: manifest.mechanics_session_id ?? randomUUID(), session, dir, run, live, log, frame: session.first };
    try {
      if (condition) {
        active.trial = await startTrial({ directory, dataDir, condition, sessionId: active.sessionId,
          game: active.game, target, sourceRevision, resume });
        await active.trial.sample(active.frame);
      }
      if (resume) {
        await restore(active, 'gateway', active.trial);
        await active.trial?.restored(log);
      } else {
        if (baseline) live.usage(baseline);
        await live.capture(session, active.frame);
        await log.initial(active.frame);
      }
    } catch (error) {
      if (resume) {
        const trial = active.trial;
        active = undefined;
        await Promise.allSettled([session.close(), log.close(), live.stop(), trial?.abandon()]);
      } else { active.failed = true; await finish(); }
      throw error;
    }
  }
  async function act({ session_id, request_id, actions }) {
    requireThat(active && !active.failed && !active.trial?.ended && session_id === active.sessionId
      && active.log.status().lastTurn < 10000, 'Expected an active headless session within the turn limit');
    const { session, run, log, trial } = active;
    const shots = [];
    let plans, error, failure, stoppedMs;
    try {
      plans = planGestures(run.game, actions, active.frame, active.menu);
    } catch (cause) {
      error = /^Invalid action at index [0-9]+: /.test(cause.message) ? cause.message : 'Unsupported gesture';
      // Preflight rejected the whole schedule. No gesture was attempted.
    }
    const timed = actions.map((action, i) => ({ ...action, duration: plans?.[i].ms ?? 0 }));
    let preview;
    try { preview = await log.submit(timed, active.frame.history?.now_ms); }
    catch (cause) {
      active.failed = true;
      await session.close();
      throw cause;
    }
    try {
      if (plans) await trial?.begin(request_id, actions);
      for (const [index, plan] of (plans ?? []).entries()) {
        if (active.failed) throw Error('Cancelled');
        const action = actions[index];
        failure = 'unknown';
        let advanced;
        try { advanced = await advance(active, action, plan, shots, preview); }
        catch (cause) {
          if (active.failed || session.lost || action.mode !== 'menu') throw cause;
          failure = 'failed';
          error = log.completed ? 'Menu preview unavailable. Earlier gestures completed.'
            : 'Menu preview unavailable. The game is still parked.';
          break;
        }
        const interrupted = advanced && active.frame.stop?.interrupted;
        await log.confirm(active.frame, active.overlay, advanced);
        if (advanced) {
          await active.live.capture(session, active.frame);
          active.live.progress(active.frame.story);
        }
        failure = undefined;
        if (advanced) await trial?.sample(active.frame);
        if (interrupted) {
          requireThat(trial?.ended, 'Unverified interruption');
          stoppedMs = active.frame.stop.elapsed_ms;
          failure = undefined;
        }
        if (trial?.ended) break;
      }
      if (stoppedMs != null || (log.completed && actions[log.completed - 1].type !== 'screenshot'))
        shots.push(image(active.overlay ?? active.frame));
    } catch {
      if (!session.lost) active.failed = true;
      error = 'Game stopped during input. Check status and recover this turn. Do not replay the batch.';
    }
    try {
      const { completed, timing } = await log.finish({ error, failure, ended: trial?.ended, stoppedMs, shots,
        frame: active.frame, visible: active.overlay ?? active.frame });
      if (plans) await trial?.end(actions, completed, Boolean(error), stoppedMs);
      if (session.lost && !active.failed) await replaceLost(active);
      if (error) return { isError: true, gestureError: { error, completed, timing, recovery: log.status().recovery }, content: shots };
      if (trial?.ended) return { content: [text({ phase: 'ended' }), ...shots], timing };
      return { content: shots, timing };
    } catch (cause) {
      active.failed = true;
      throw cause;
    } finally {
      if (active.failed) await session.close();
    }
  }
  return {
    finish, status, finalizeTrial,
    usage(event) { active?.live.usage(event); },
    resume: manifest => start({ game: manifest.game_id }, manifest, true),
    async suspend() {
      const current = active;
      requireThat(current && !current.failed && !current.sealed && !current.trial?.ended, 'Cannot suspend');
      active = undefined;
      current.run.recording = 'suspended';
      await Promise.all([current.session.close(), current.live.stop(), current.log.close(), current.trial?.abandon()]);
    },
    get terminalPending() { return active?.trial?.ended && !active.sealed; },
    cancel() {
      loading?.abort();
      if (active && !active.sealed) { active.failed = true; void active.session.close(); }
    },
    async call(name, args, manifest, baseline) {
      if (name === 'list_games') {
        const installed = await editions();
        return { content: [text({ games: [...installed.keys()].sort().map(slug => ({ slug, launchable: true })) })] };
      }
      if (active && !(name === 'session' && args.operation === 'close')) await replaceLost(active);
      if (name === 'status') return { content: [text(status())] };
      if (name === 'session') {
        if (args.operation === 'recover' && active && args.session_id === active.sessionId)
          return active.log.recover(args.turn);
        if (args.operation === 'start') await start(args, manifest, false, baseline);
        else if (args.operation === 'close') await finish();
        else throw Error('Unsupported session operation');
        return { content: [text(status())] };
      }
      if (name === 'observe' && active && !active.sealed && !active.failed) {
        if (args.session_id !== undefined) {
          const { session_id, ...options } = args;
          requireThat(session_id === active.sessionId, 'Wrong session');
          const result = await observeHistory(active, options);
          if (!result.isError) await active.log.observe();
          return result;
        }
        await active.log.observe();
        return { content: [image(active.overlay ?? active.frame)] };
      }
      if (name === 'act') return act(args);
      throw Error('Unsupported operation');
    }
  };
}
