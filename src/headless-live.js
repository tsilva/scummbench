import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { actionFeed, spectator } from './spectator.js';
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

export function headlessLive(directory, agent, run) {
  const frames = liveFrames();
  const activity = actionFeed();
  const schedule = headlessSchedule();
  let offsets, submitted;
  const channel = spectator({ run_id: run.id, headlessFrame: frames.read }, activity.recent);
  const file = path.join(directory, 'headless.json');
  const temp = path.join(directory, '.headless-' + run.id);
  let pending;
  async function publish(live) {
    const meta = { schema_version: 1, mode: 'headless-development', agent, run, live };
    try {
      await writeFile(temp, JSON.stringify(meta) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temp, file);
    } catch { await rm(temp, { force: true }).catch(() => {}); }
  }
  function refresh() {
    pending ??= publish(true).finally(() => { pending = undefined; });
  }
  // The heartbeat must continue while a slow agent holds a frozen frame.
  const timer = setInterval(refresh, 2000);
  timer.unref();
  refresh();
  return {
    observe(png) {
      frames.observe(png);
      if (offsets) {
        activity.completeStep(offsets(frames.previewMs || Math.max(0, Date.now() - submitted), true));
        offsets = null;
      }
    },
    submit(actions, offset, turn) {
      submitted = Date.now();
      offsets = schedule(actions);
      activity.submit(actions, offset, new Date(submitted).toISOString(), undefined, turn);
      return frames.beginStep();
    },
    async stop() {
      clearInterval(timer);
      await pending;
      await Promise.all([channel.stop(), publish(false)]);
    }
  };
}
