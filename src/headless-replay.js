import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { resolveHeadless } from './backbone.js';
import { digest, json, requireThat, root } from './contracts.js';
import { boundedFile } from './headless-library.js';
import { cleanEnv } from './process.js';
import { frameMs } from './recording.js';
import { packageReplay } from './replay.js';
import { hash } from '../web/replay-model.js';
import { headlessSchedule } from './headless-timing.js';

// Agent thinking time is outside the engine clock. Align each submitted
// batch with its frozen observation and its receipt with the following one.
export function headlessTimeline(entry, recording, trajectory) {
  const { checks, tick, elapsed } = recording;
  requireThat(recording.target === entry.target && Number.isSafeInteger(elapsed) && elapsed >= 0
    && elapsed <= 21600000 && Array.isArray(checks) && checks.length === tick && tick > 0 && tick <= 200000
    && checks.every((row, i) => row[0] === i + 1 && Number.isSafeInteger(row[1]) && (!i || row[1] >= checks[i - 1][1]))
    && checks.at(-1)[1] - checks[0][1] === elapsed, 'Invalid engine clock');
  const frames = [], actions = [];
  const schedule = headlessSchedule();
  let batch, turn = 0;
  for (const row of trajectory) {
    if (row.type === 'decision') turn++;
    if (row.type === 'decision' && row.decision.type === 'act') {
      requireThat(!batch && frames.length && Array.isArray(row.decision.actions) && row.decision.actions.length > 0
        && row.decision.actions.length <= 32, 'Invalid batch');
      batch = row.decision.actions;
    }
    if (row.type !== 'observation') continue;
    const previous = frames.at(-1);
    const held = previous && row.tick === previous.tick && previous.sha256 === row.image?.sha256
      && batch?.every(a => a.type === 'screenshot' || a.mode === 'menu' || (a.type === 'key' && a.duration === 0) || (a.type === 'wait' && a.ms === 0));
    requireThat(Number.isSafeInteger(row.tick) && frames.length <= 10000 && (held || row.tick > (previous?.tick ?? 0)) && row.tick <= tick
      && typeof row.image.sha256 === 'string' && hash.test(row.image.sha256), 'Invalid frame');
    const at = checks[row.tick - 1][1] - checks[0][1];
    const offsets = batch && schedule(batch)(at - previous.at);
    for (const [index, { type, x, y, ms, buttons, from_x, from_y }] of (batch ?? []).entries()) {
      requireThat(['keyboard', 'screenshot', 'key'].includes(type)
        || (type === 'mouse' && Number.isInteger(buttons) && buttons >= 0 && buttons <= 7
          && ((x === undefined && y === undefined) || (Number.isFinite(x) && Number.isFinite(y)))) || (type === 'wait' && Number.isSafeInteger(ms) && ms >= 0 && ms <= 10000)
        || (type === 'drag' && [x, y, from_x, from_y].every(Number.isFinite))
        || (['click', 'move'].includes(type) && Number.isFinite(x) && Number.isFinite(y)), 'Invalid headless action');
      actions.push({ n: actions.length + 1, turn, type, at: previous.at, stepMs: offsets[index], received: at, state: 'replayed',
        ...(type === 'wait' ? { ms } : x === undefined ? {} : { x, y }), ...(type === 'drag' && { from_x, from_y }), ...(type === 'mouse' && { buttons }) });
    }
    batch = null;
    if (!held) frames.push({ tick: row.tick, sha256: row.image.sha256, at });
  }
  requireThat(!batch && frames.at(-1)?.tick === tick && (entry.actions == null || actions.length === entry.actions),
    'Incomplete headless trace');
  return { frames, actions, duration: (Math.ceil(elapsed / frameMs) + 1) * frameMs };
}

async function* observations(directory, frames, duration) {
  const folder = path.join(directory, 'screenshots');
  requireThat((await lstat(folder)).isDirectory(), 'Invalid screenshot directory');
  let i = -1, png;
  for (let at = 0; at < duration; at += frameMs) {
    if (i < 0 || frames[i + 1]?.at <= at) {
      do { i++; } while (frames[i + 1]?.at <= at);
      const { sha256 } = frames[i];
      png = await boundedFile(path.join(folder, sha256 + '.png'), 16 * 1024 * 1024);
      requireThat(digest(png) === sha256, 'Changed screenshot');
    }
    yield png;
  }
}

async function* engineFrames(engine, recording, frames) {
  const child = spawn(process.execPath, ['--liftoff-only', path.join(root, 'src/headless-video.js'),
    engine.checkout, engine.games], { env: cleanEnv(), stdio: ['pipe', 'pipe', 'ignore'], timeout: 620000 });
  const result = once(child, 'close').catch(() => [1]);
  child.stdin.on('error', () => child.kill());
  child.stdin.end(JSON.stringify({ recording, frames }));
  try {
    yield* child.stdout;
    requireThat((await result)[0] === 0, 'Engine replay failed');
  } finally {
    if (child.exitCode == null) child.kill();
    await result;
  }
}

async function encode(source, video) {
  const encoder = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'pipe',
    '-f', 'image2pipe', '-framerate', String(1000 / frameMs), '-vcodec', 'png', '-i', 'pipe:0',
    '-an', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264',
    '-threads', '2', '-preset', 'veryfast', '-crf', '16', '-g', '24', '-movflags', '+faststart', '-n', video],
    { env: cleanEnv(), stdio: ['pipe', 'ignore', 'ignore'], timeout: 630000 });
  const result = once(encoder, 'close').catch(() => [1]);
  try {
    await pipeline(source, encoder.stdin);
    requireThat((await result)[0] === 0, 'Encoding failed');
  } finally {
    if (encoder.exitCode == null) encoder.kill();
    await result;
  }
}

async function engineFor(target) {
  // Use operator configuration only. A run must never select a module
  // to import, even when its original --scummweb checkout still exists.
  const local = await json(path.join(root, '.local/headless-replay.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return {};
  });
  const { directory: checkout } = await resolveHeadless(process.env.SCUMMWEB_DIR ?? local.scummweb);
  const games = process.env.SCUMMBENCH_HEADLESS_GAMES ?? local.games ?? path.join(checkout, '.local/replay/games');
  if (path.isAbsolute(games) && (await lstat(path.join(games, target))).isDirectory()
      && (await lstat(path.join(checkout, 'agent-backbone/src/headless.js'))).isFile()) return { checkout, games };
}

// Only called on explicit playback/download. Keep the final immutable
// package beside the private trace. Never write a result or verification flag.
export async function renderHeadless(entry) {
  const { directory, game, id, started, target } = entry;
  const trace = await boundedFile(path.join(directory, 'recording.json'), 64 * 1024 * 1024);
  const events = await boundedFile(path.join(directory, 'trajectory.jsonl'), 32 * 1024 * 1024);
  const key = digest(JSON.stringify([2, id, game, started, entry.agent, digest(trace), digest(events)]));
  const file = mode => path.join(directory, '.' + mode + '-' + key + '.scummreplay');
  const cached = async mode => {
    const stat = await lstat(file(mode)).catch(() => null);
    if (!stat) return false;
    requireThat(stat.isFile() && stat.size > 44, 'Invalid cached replay');
    return true;
  };
  if (await cached('engine')) return { file: file('engine'), mode: 'engine' };
  const recording = JSON.parse(trace);
  const { actions, frames, duration } = headlessTimeline(entry, recording, events.toString().trim().split('\n').map(JSON.parse));
  const engine = await engineFor(target).catch(() => null);
  const temp = await mkdtemp(path.join(directory, '.render-'));
  try {
    let mode = 'observations';
    const video = path.join(temp, 'video.mp4');
    if (engine) {
      try {
        await encode(engineFrames(engine, recording, frames), video);
        mode = 'engine';
      } catch {
        // Never present a partially matched video as an engine replay.
        await rm(video, { force: true });
      }
    }
    if (mode === 'observations') {
      if (await cached(mode)) return { file: file(mode), mode };
      await encode(observations(directory, frames, duration), video);
    }
    const agent = entry.agent.replaceAll(' ', '-');
    const replay = { schema: 1, id, game, started, agent, version: null,
      offset: 0, duration, finished: true, actions, points: [], usage: [], gaps: [], idle: [] };
    await packageReplay(video, replay, path.join(temp, 'package'), file(mode));
    return { file: file(mode), mode };
  } finally { await rm(temp, { recursive: true, force: true }); }
}
