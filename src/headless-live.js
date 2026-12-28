import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { actionFeed, spectator } from './spectator.js';
import { recording, frameMs } from './recording.js';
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

export function headlessLive(directory, agent, run, reclaim = false, menuButton) {
  const frames = liveFrames();
  // The local spectator is a short preview. Record the engine's read-only
  // history separately, on one continuous grid across all turns.
  let now = 0, next = 0, last, turnStart;
  const recorder = !reclaim && process.env.SCUMMBENCH_LIVE_CAPTURE === '1' && process.env.SCUMMBENCH_RECORD !== '0'
    ? recording(directory, { run_id: run.id, game: displayGame(run), started_at: run.started,
      label: agent.replaceAll(' ', '-') }, () => now) : null;
  const activity = actionFeed(undefined, menuButton);
  const recorded = recorder && actionFeed(recorder, menuButton);
  const gameSchedule = headlessSchedule();
  async function capture(session, frame) {
    if (!recorder || recorder.failed || closing) return;
    try {
      const { now_ms: end, earliest_ms: earliest } = frame.history;
      if (!Number.isSafeInteger(end) || end < now || next < earliest || end - now > 60000 ||
          (!last && end !== 0)) return recorder.fail();
      now = end;
      // Journal the dispatches before their video becomes available, even
      // if later gestures in this turn are still executing.
      if (frame.pointer && (!last || frame.pointer.length)) recorder.pointer(frame.pointer);
      last = frame.png;
      while (next < end && !recorder.failed) {
        const times = [];
        while (next < end && times.length < 8) {
          times.push(next);
          next += frameMs;
        }
        const samples = await session.readFrames(times);
        if (samples.length !== times.length) return recorder.fail();
        for (const [i, sample] of samples.entries()) {
          if (!Number.isSafeInteger(sample.ms) || sample.ms < 0 || sample.ms > times[i]) return recorder.fail();
          recorder.frame(sample.png);
        }
      }
      if (next === end) {
        recorder.frame(last);
        next += frameMs;
      }
    } catch { recorder.fail(); }
  }
  function stopRecording() {
    if (!recorder || draining) return draining;
    if (last && now % frameMs) recorder.frame(last);
    return draining = recorder.stop();
  }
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
  let cost = null;
  function usage(event) {
    if (closing || !recorder) return;
    cost = event.cumulative_usd;
    recorder.usage(event);
  }
  function progress(story) {
    if (!story || closing || story.points.length <= (run.story?.points.length ?? 0)) return;
    run.story = story;
    recorder?.milestones(story.points.map(({ progress }) => ({ progress, at: Date.now(), actions: count, api_equivalent_usd: cost })));
    refresh();
  }
  return {
    progress, usage, capture, capturing: Boolean(recorder),
    // Project the clock once so the catalog never has to open engine traces.
    indexTimes(recording) {
      if (!run.story?.points?.length || !recording.checks?.length) return;
      const start = recording.checks[0][1];
      run.storyTimes = run.story.points.map(({ tick }) => recording.checks[tick - 1]?.[1] - start);
    },
    observe(png, states, stoppedMs, timing) {
      if (closing) return;
      frames.observe(png);
      if (batch) {
        const duration = frames.previewMs || Math.max(0, Date.now() - submitted);
        // Omitted steps never consume preview time. Show their receipts at
        // the boundary where execution stopped, as on the replay timeline.
        const executed = states ? batch.filter((_, i) => states[i] === 'executed') : batch;
        if (recorded) {
          const elapsed = now - turnStart;
          const starts = gameSchedule(executed)(elapsed - (stoppedMs ?? 0));
          if (stoppedMs != null) starts.push(elapsed - stoppedMs);
          // MCP records exact gesture boundaries. Diagnostic batches have
          // only a turn boundary and the engine's gesture schedule.
          recorded.completeStep(batch.map((_, i) => timing && i > 0 && timing.action_end_ms[i - 1] != null
            ? timing.action_end_ms[i - 1] - turnStart : starts[i] ?? elapsed), states, stoppedMs);
        }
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
      turnStart = now;
      recorded?.submit(actions, offset, timestamp, undefined, turn);
      activity.submit(actions, offset, timestamp, undefined, turn);
      return frames.beginStep();
    },
    closing() {
      closing = { ...run };
      stopRecording();
      refresh();
    },
    finalize,
    async stop() { await Promise.all([channel.stop(), finalize(), stopRecording()]); }
  };
}
