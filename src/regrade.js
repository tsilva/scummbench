import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { lstat, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { boundedFile, digest, requireThat } from './contracts.js';
import { storyPoints } from './headless-library.js';
import { engineFor, headlessTimeline, replayConfig } from './headless-replay.js';
import { hash } from '../web/replay-model.js';

// Resolve the same compiled map as a fresh ScummWEB worker, including changes
// to the tracker. A recording never chooses a checkout or executable.
async function currentMap(entry) {
  const { checkout } = await replayConfig(entry.target);
  const { loadGameProgress } = await import(pathToFileURL(path.join(checkout, 'scripts/generate-game-progress.mjs')));
  const { revision, map } = await loadGameProgress(entry.game);
  requireThat(map.game === entry.game && typeof revision === 'string' && hash.test(revision), 'Invalid map');
  return revision;
}

const receiptFile = (entry, revision) => path.join(entry.directory, '.progress-' + revision + '.json');
const inputs = [['recording.json', 64 * 1024 * 1024], ['trajectory.jsonl', 32 * 1024 * 1024]];
async function readInputs(entry) {
  const [trace, events] = await Promise.all(inputs.map(([file, limit]) => boundedFile(path.join(entry.directory, file), limit)));
  return { trace, events, fingerprint: digest(JSON.stringify([entry.id, entry.target, entry.actions, entry.duration,
    digest(trace), digest(events)])) };
}

// Keep only file identities, format and hashes between catalog polls.
// A recording can still play as video even if its format predates verification.
const cache = new Map();
async function inputInfo(entry, includeEvents = false) {
  const stats = await Promise.all(inputs.map(async ([file, limit]) => {
    const stat = await lstat(path.join(entry.directory, file), { bigint: true });
    requireThat(stat.isFile() && stat.size > 0 && stat.size <= limit, 'Invalid source');
    return [stat.dev, stat.ino, stat.size, stat.ctimeNs].join('/');
  }));
  const key = [entry.id, entry.target, entry.actions, entry.duration, ...stats].join(':');
  const previous = cache.get(entry.directory);
  if (previous?.key === key && (!includeEvents || previous.fingerprint)) return previous;
  const source = includeEvents ? await readInputs(entry) : null;
  const trace = source?.trace ?? await boundedFile(path.join(entry.directory, inputs[0][0]), inputs[0][1]);
  const recording = JSON.parse(trace);
  const supported = recording.source === 'headless-v1' && recording.target === entry.target;
  const info = { key, supported, fingerprint: source?.fingerprint };
  if (cache.size >= 1024) cache.clear();
  cache.set(entry.directory, info);
  return info;
}

async function savedProgress(entry, revision) {
  const { checksum, ...saved } = JSON.parse(await boundedFile(receiptFile(entry, revision), 32768));
  requireThat(checksum === digest(JSON.stringify(saved)), 'Damaged progress receipt');
  const points = storyPoints(saved, entry.game);
  const times = saved.times;
  requireThat(saved.schema === 1 && saved.revision === revision && points && Array.isArray(times)
    && times.length === points.length && times.every((ms, i) => Number.isSafeInteger(ms) && ms >= 0
      && ms <= saved.elapsed && (!i || ms >= times[i - 1]))
    && Number.isSafeInteger(saved.elapsed) && (entry.duration == null || saved.elapsed === entry.duration)
    && saved.fingerprint === (await inputInfo(entry, true)).fingerprint, 'Invalid recomputed progress');
  return { points, times, duration: saved.elapsed, mapRevision: revision, progressState: 'recomputed' };
}

export async function inspectProgress(entries) {
  const maps = new Map();
  for (const entry of entries) {
    if (!entry.headless) continue;
    const key = entry.game;
    if (!maps.has(key)) maps.set(key, await currentMap(entry).catch(() => null));
    const revision = maps.get(key);
    entry.currentRevision = revision;
    if (!revision) entry.progressState = 'unknown';
    else if (entry.mapRevision === revision) entry.progressState = 'current';
    else if (entry.live || ['finalizing', 'recovering'].includes(entry.recording)) entry.progressState = 'pending';
    else if (!entry.playable) entry.progressState = 'blocked';
    else {
      const saved = await savedProgress(entry, revision).catch(() => null);
      if (saved) Object.assign(entry, saved);
      else if (!(await inputInfo(entry).catch(() => null))?.supported) entry.progressState = 'blocked';
      else entry.progressState = entry.mapRevision ? 'outdated' : 'missing';
    }
  }
}

// Only the explicit CLI runs the verifier. No screenshots, model calls,
// clock pacing, observation fallback or writes to the original evidence.
export async function recompute(entry, pools) {
  requireThat(['missing', 'outdated'].includes(entry.progressState) && entry.playable && !entry.live, 'Not eligible');
  const revision = entry.currentRevision;
  requireThat(typeof revision === 'string' && hash.test(revision), 'Invalid map revision');
  const source = await readInputs(entry);
  const recording = JSON.parse(source.trace);
  requireThat(recording.source === 'headless-v1', 'Unsupported recording');
  requireThat(entry.duration == null || entry.duration === recording.elapsed, 'Changed duration');
  const { frames } = headlessTimeline(entry, recording, source.events.toString().trim().split('\n').map(JSON.parse));
  const engine = await engineFor(entry.target);
  requireThat(engine, 'Missing game');
  const { checkout, games } = engine;
  const key = JSON.stringify([checkout, games]);
  if (!pools.has(key)) {
    const { createHeadlessPool } = await import(pathToFileURL(path.join(checkout, 'agent-backbone/src/headless.js')));
    pools.set(key, await createHeadlessPool(games));
  }
  const story = await pools.get(key).verify(recording, frames);
  const points = storyPoints(story, entry.game);
  requireThat(points && story.revision === revision && points.at(-1).tick <= recording.tick, 'Unverified milestones');
  const times = points.map(p => recording.checks[p.tick - 1][1] - recording.checks[0][1]);
  const receipt = { schema: 1, game: entry.game, revision, fingerprint: source.fingerprint, elapsed: recording.elapsed, points, times };
  receipt.checksum = digest(JSON.stringify(receipt));
  const temp = path.join(entry.directory, '.progress-' + randomUUID());
  try {
    await writeFile(temp, JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    requireThat(await currentMap(entry) === revision && (await inputInfo(entry, true)).fingerprint === source.fingerprint, 'Evidence changed');
    await rename(temp, receiptFile(entry, revision));
  } finally { await rm(temp, { force: true }); }
  return points.at(-1).progress;
}

export async function regradeCommand(args) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: { runs: string, run: string, game: string, apply: { type: 'boolean' } } });
  const { recordings } = await import('./replay-download.js');
  const library = await recordings(values.runs);
  const rows = [...library.values()].filter(row => row.headless && (values.run === undefined || row.id === values.run)
    && (values.game === undefined || row.game === values.game));
  requireThat(rows.length || (values.run === undefined && values.game === undefined), 'No matching headless runs');
  await inspectProgress(rows);
  const pools = new Map(), runs = [];
  let needed = 0, recomputed = 0, failed = 0;
  for (const entry of rows) {
    const result = { id: entry.id, game: entry.game, status: entry.progressState, progress: entry.points?.at(-1)?.progress ?? null };
    if (['outdated', 'missing'].includes(entry.progressState)) {
      needed++;
      if (values.apply) {
        try {
          result.progress = await recompute(entry, pools);
          result.status = 'recomputed';
          recomputed++;
        } catch {
          result.status = 'failed';
          failed++;
        }
      }
    }
    runs.push(result);
  }
  process.stdout.write(JSON.stringify({ needed, recomputed, failed, runs }, null, 2) + '\n');
  if (failed || (values.apply && runs.some(r => ['unknown', 'blocked', 'pending'].includes(r.status)))) process.exitCode = 1;
}
