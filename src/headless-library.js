import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { boundedFile, digest } from './contracts.js';
import targets from './headless-targets.json' with { type: 'json' };
import { localTarget } from './local-library.js';
import { hash, runId } from '../web/replay-model.js';

// Only expose first crossings, never raw native state or map predicates.
export function storyPoints(story, game) {
  if (story?.game !== game || typeof story?.revision !== 'string' || !hash.test(story.revision)
      || !Array.isArray(story.points) || !story.points.length || story.points.length > 101) return;
  const points = [];
  for (const point of story.points) {
    if (!Number.isSafeInteger(point?.tick) || point.tick <= (points.at(-1)?.tick ?? 0) || point.tick > 200000
      || !Number.isSafeInteger(point.progress) || point.progress <= (points.at(-1)?.progress ?? -1)
      || point.progress > 100) return;
    points.push({ tick: point.tick, progress: point.progress });
  }
  return points;
}

// Early batches had neither UUIDs nor absolute timestamps. Derive a stable
// local link from the immutable batch and slot, even if the store moves.
function legacyId(batch, slot) {
  const hex = digest(batch + '/' + slot);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
}

export async function headlessRows(directory, batch) {
  const file = path.join(directory, batch ? 'summary.json' : 'headless.json');
  const bytes = await boundedFile(file, 4 * 1024 * 1024);
  const meta = JSON.parse(bytes);
  if (meta.mode !== 'headless-development' || meta.schema_version !== 1) return [];
  const runs = batch ? meta.runs : [meta.run];
  if (!Array.isArray(runs) || runs.length > 256) return [];
  const end = (await lstat(file)).mtimeMs;
  const live = !batch && meta.live === true;
  if (live && Math.abs(Date.now() - end) >= 15000) return [];
  const fingerprint = digest(bytes);
  const agent = typeof meta.agent === 'string' && /^[a-zA-Z0-9_+. -]{1,120}$/.test(meta.agent) ? meta.agent : 'Agent';
  const rows = [];
  for (const run of runs) {
    try {
      if (!run || !/^[0-9]{3}$/.test(run.directory) || typeof run.directory !== 'string'
          || typeof run.game !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(run.game)) continue;
      const dir = batch ? path.join(directory, run.directory) : directory;
      if (!(await lstat(dir)).isDirectory()) continue;
      const id = run.id ?? legacyId(fingerprint, run.directory);
      const started = run.started ?? new Date(end - meta.wall_ms + run.start_ms).toISOString();
      if (typeof id !== 'string' || !runId.test(id) || new Date(started).toISOString() !== started) continue;
      const game = localTarget.test(run.game) && typeof run.slug === 'string' && /^[a-z0-9-]{1,100}$/.test(run.slug)
        ? run.slug : Object.hasOwn(targets, run.game) ? targets[run.game] : run.game.toLowerCase().replaceAll('_', '-');
      const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
      // Project only bounded counters and known states. Worker messages and
      // private paths must never reach the recording catalog.
      const points = storyPoints(run.story, game);
      const health = points ? { points } : {};
      const times = run.storyTimes;
      if (points && Array.isArray(times) && times.length === points.length && count(run.game_ms) != null
          && times.every((ms, i) => count(ms) != null && ms <= run.game_ms && (!i || ms >= times[i - 1]))) {
        health.times = times;
      }
      if (['recording', 'suspended', 'degraded', 'finalizing', 'recovering', 'ready', 'recovered', 'failed'].includes(run.recording)) {
        health.recording = run.recording;
        if (count(run.recording_blocks)) health.blocks = run.recording_blocks;
        if (count(run.recording_tick)) health.checkpointTick = run.recording_tick;
        if (['capture', 'storage', 'recovery'].includes(run.recording_error)) health.recordingError = run.recording_error;
      } else if (run.failure === 'recording') health.recording = 'failed';
      if (live) {
        rows.push({ id, started, game, directory: dir, headless: true, agent, playable: false, ...health,
          live: !['finalizing', 'recovering'].includes(health.recording),
          actions: count(run.submitted ?? run.actions), decisions: count(run.turns ?? run.decisions) });
        continue;
      }
      const trace = await lstat(path.join(dir, 'recording.json')).catch(() => null);
      const events = await lstat(path.join(dir, 'trajectory.jsonl')).catch(() => null);
      const playable = health.recording !== 'failed' && !!(trace?.isFile() && trace.size && events?.isFile() && events.size);
      rows.push({ id, started, game, directory: dir, target: run.game, headless: true, agent, playable, ...health,
        actions: count(run.submitted ?? run.actions), decisions: count(run.turns ?? run.decisions), duration: count(run.game_ms), failed: !!run.failure });
    } catch { /* An incomplete attempt must not hide its siblings. */ }
  }
  return rows;
}
