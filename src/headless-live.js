import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { actionFeed, spectator } from './spectator.js';
import { recording } from './recording.js';
import { displayGame } from './local-library.js';
import { headlessSchedule } from './headless-timing.js';

// The engine can advance seconds in a few milliseconds. Give every viewer
// the same short burst, dropping old previews when the next turn starts.
export function liveFrames(now = () => performance.now()) {
  let latest, watchedUntil = 0, start = 0;
  const burst = [];
  return {
    read() {
      const time = now();
      watchedUntil = time + 1500;
      return burst[Math.floor((time - start) / 125)] ?? latest;
    },
    observe(png) { latest = png; },
    get previewMs() { return burst.length * 125; },
    beginStep() {
      burst.length = 0;
      if (now() >= watchedUntil) return;
      return png => {
        if (burst.length >= 6 || png.byteLength > 4194304) return;
        if (!burst.length) start = now();
        burst.push(png);
      };
    }
  };
}

export function headlessLive(directory, agent, run, reclaim = false) {
  const frames = liveFrames();
  // Opt in to a wall-clock copy of the spectator view. No credentials or
  // uploader run inside the gateway. Never capture journal reconstruction.
  const recorder = !reclaim && process.env.SCUMMBENCH_LIVE_CAPTURE === '1' && process.env.SCUMMBENCH_RECORD !== '0'
    ? recording(directory, { run_id: run.id, game: displayGame(run), started_at: run.started,
      label: agent.replaceAll(' ', '-') }, 'png') : null;
  const activity = actionFeed(recorder);
  let count = 0, draining;
  const schedule = headlessSchedule();
  let batch, submitted;
  const channel = spectator({ run_id: run.id, reclaim, headlessFrame: frames.read }, activity.recent);
  const file = path.join(directory, 'headless.json');
  const temp = path.join(directory, '.headless-' + run.id);
  let pending, closing;
  async function publish(live) {
    // Rebuilding the journal must not rewind the displayed action counters.
    const snapshot = closing && live
      ? { ...closing, recording: run.recording, recording_error: run.recording_error } : run;
    const meta = { schema_version: 1, mode: 'headless-development', agent, run: snapshot, live };
    try {
      await writeFile(temp, JSON.stringify(meta) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temp, file);
      return true;
    } catch {
      await rm(temp, { force: true }).catch(() => {});
      return false;
    }
  }
  function refresh() {
    pending ??= publish(true).finally(() => { pending = undefined; });
  }
  // The heartbeat must continue while a slow agent holds a frozen frame.
  const timer = setInterval(refresh, 2000);
  timer.unref();
  refresh();
  let finalized;
  function finalize() {
    clearInterval(timer);
    return finalized ??= Promise.resolve(pending).then(() => publish(false));
  }
  // Publish peaks at confirmed engine boundaries, including a tracked zero.
  function progress(story) {
    if (!story || closing || story.points.length <= (run.story?.points.length ?? 0)) return;
    run.story = story;
    recorder?.milestones(story.points.map(({ progress }) => ({ progress, at: Date.now(), actions: count, api_equivalent_usd: null })));
    refresh();
  }
  return {
    progress,
    // Project the clock once so the catalog never has to open engine traces.
    indexTimes(recording) {
      if (!run.story?.points?.length || !recording.checks?.length) return;
      const start = recording.checks[0][1];
      run.storyTimes = run.story.points.map(({ tick }) => recording.checks[tick - 1]?.[1] - start);
    },
    observe(png, states, stoppedMs) {
      if (closing) return;
      frames.observe(png);
      recorder?.start(frames.read);
      if (batch) {
        const duration = frames.previewMs || Math.max(0, Date.now() - submitted);
        // Omitted steps never consume preview time. Show their receipts at
        // the boundary where execution stopped, as on the replay timeline.
        const executed = states ? batch.filter((_, i) => states[i] === 'executed') : batch;
        if (stoppedMs != null) executed.push({ duration: stoppedMs });
        const offsets = schedule(executed)(duration, true);
        activity.completeStep(batch.map((_, i) => offsets[i] ?? duration), states, stoppedMs, submitted + duration);
        batch = null;
      }
    },
    submit(actions, offset, turn, timestamp = new Date().toISOString()) {
      if (closing) return;
      count = offset + actions.length;
      submitted = Date.parse(timestamp);
      batch = actions;
      activity.submit(actions, offset, timestamp, undefined, turn);
      return frames.beginStep();
    },
    closing() {
      closing = { ...run };
      draining = recorder?.stop();
      refresh();
    },
    finalize,
    async stop() { await Promise.all([channel.stop(), finalize(), draining ?? recorder?.stop()]); }
  };
}
