import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, open, readFile, rm, link, mkdtemp } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { cleanEnv } from './process.js';
import { digest, requireThat } from './contracts.js';
import { fixedResult, interactiveResult } from './results-feed.js';
import { frameMs } from './recording.js';
import { maxIndex, validateReplay } from '../web/replay-model.js';

async function regular(file, limit = Infinity) {
  const stat = await lstat(file);
  requireThat(stat.isFile() && stat.size <= limit, 'Invalid replay file');
  return stat.size;
}
async function optional(file) {
  try {
    await regular(file, maxIndex);
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Freeze a prefix before remuxing. The writer can append or stop at any point.
// FFmpeg emits one moof + mdat per frame, even when the picture is unchanged.
async function prefix(file) {
  const size = await regular(file);
  const input = await open(file, 'r');
  let offset = 0, end = 0, frames = 0, fragment = false;
  const buffer = Buffer.alloc(256 * 1024);
  let base = 0, available = 0;
  try {
    while (offset + 8 <= size) {
      if (offset + 8 > base + available) {
        base = offset;
        available = (await input.read(buffer, 0, buffer.length, base)).bytesRead;
        requireThat(available >= 8, 'Short video read');
      }
      const pos = offset - base;
      const length = buffer.readUInt32BE(pos), type = buffer.toString('ascii', pos + 4, pos + 8);
      if (length < 8 || offset + length > size) break;
      offset += length;
      if (type === 'moof') fragment = true;
      if (type === 'mdat' && fragment) { end = offset; frames++; fragment = false; }
    }
  } finally { await input.close(); }
  requireThat(frames > 0, 'No complete frames');
  return { end, frames };
}
async function remux(input, end, output) {
  const child = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'pipe',
    '-f', 'mov', '-i', 'pipe:0', '-map', '0:v:0', '-c:v', 'copy', '-map_metadata', '-1', '-map_chapters', '-1',
    '-movflags', '+faststart', '-n', output], { env: cleanEnv(), stdio: ['pipe', 'ignore', 'ignore'] });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Remux failed')));
  });
  try {
    await Promise.all([done, pipeline(createReadStream(input, { end: end - 1 }), child.stdin)]);
  } finally { if (child.exitCode == null) child.kill(); }
}
async function videoHash(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function timeline(dir, frames, final, broadcast = false) {
  const file = path.join(dir, 'recording.jsonl');
  await regular(file, maxIndex * 2);
  const data = await readFile(file, 'utf8');
  const [meta, ...events] = data.slice(0, data.lastIndexOf('\n')).split('\n').map(JSON.parse);
  const { id, game, started } = meta;
  const offset = events.find(e => e.video != null)?.video;
  const duration = offset + frames * frameMs;
  const actions = [], points = [], usage = [], gaps = [], idle = [];
  let pointer;
  const sealed = events.at(-1)?.closed === frames;
  const finished = (!!final || broadcast) && sealed;
  if (finished && final) requireThat(final.run_id === id && (final.game_id ?? final.game) === game
    && final.started_at === started, 'Run mismatch');
  for (const e of events) {
    if (e.pointer) {
      pointer ??= [];
      for (const { at, x, y, buttons } of e.pointer)
        if (at < duration) pointer.push({ at, x, y, buttons });
      continue;
    }
    if (e.idle) {
      if (e.idle[0] < duration) idle.push([e.idle[0], Math.min(e.idle[1], duration)]);
      continue;
    }
    if (e.gap) {
      if (e.gap[0] < duration) gaps.push([e.gap[0], Math.min(e.gap[1], duration)]);
      continue;
    }
    if (!finished && e.at > duration) continue;
    const at = Math.min(e.at, duration);
    if (e.action) actions.push({ ...e.action, at, state: 'submitted', received: null });
    else if (e.state) {
      const row = actions[e.n - 1];
      requireThat(row && row.received === null, 'Invalid receipt');
      Object.assign(row, { received: at, state: e.state });
      if (e.stepMs != null) row.stepMs = Math.min(e.stepMs, at - row.at);
    } else if (e.progress != null) points.push({ at, progress: e.progress, actions: e.actions, cost: e.cost });
    else if ('cost' in e) usage.push({ at, cost: e.cost, tokens: e.tokens });
  }
  if (finished && final) {
    requireThat(final.usage.submitted_actions === actions.length, 'Incomplete actions');
    const read = final.kind === 'interactive_mcp' ? interactiveResult : fixedResult;
    const result = await read(dir, { localCosts: true }).catch(() => null);
    const run = result?.run;
    if (run?.completion_verified) points.push({ at: duration, progress: 100,
      actions: run.completion_actions, cost: run.points.at(-1)?.api_equivalent_usd ?? null });
    usage.push({ at: duration, cost: final.model_usage?.api_equivalent_usd ?? null, tokens: null });
  }
  const label = s => typeof s === 'string' && /^[a-zA-Z0-9_.+-]{1,120}$/.test(s) ? s : null;
  return { schema: 1, id, game, started, agent: label(meta.agent) ?? 'Agent', version: label(meta.version),
    ...(broadcast && meta.clock === 'game' && { clock: 'game' }),
    offset, duration, finished, actions, points, usage, gaps, idle, ...(pointer && { pointer }) };
}

// A portable file is a bounded, hashed JSON index followed by a seekable MP4.
// Keep both large copies on disk and publish the completed export exclusively.
export async function exportReplay(dir, out) {
  const temp = await mkdtemp(path.join(path.dirname(out), '.replay-'));
  const video = path.join(temp, 'video.mp4'), output = path.join(temp, randomUUID());
  try {
    const manifest = await optional(path.join(dir, 'run.json')) ?? await optional(path.join(dir, 'result.json'));
    const input = path.join(dir, 'recording.mp4');
    const { end, frames } = await prefix(input);
    const replay = await timeline(dir, frames, manifest?.finished_at ? manifest : null);
    await remux(input, end, video);
    return await packageReplay(video, replay, output, out);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

// Both capture paths supply a private temporary file on the destination volume.
export async function packageReplay(video, replay, output, out) {
  replay.size = await regular(video);
  replay.video = await videoHash(video);
  const index = Buffer.from(JSON.stringify(validateReplay(replay)));
  requireThat(index.length <= maxIndex, 'Replay index too large');
  const header = Buffer.alloc(44);
  header.write('SCUMMR01');
  header.writeUInt32BE(index.length, 8);
  header.write(digest(index), 12, 'hex');
  await pipeline((async function* () {
    yield header;
    yield index;
    yield* createReadStream(video);
  })(), createWriteStream(output, { mode: 0o600, flags: 'wx' }));
  await link(output, out);
  return { file: out, run_id: replay.id, finished: replay.finished, actions: replay.actions.length,
    duration_ms: replay.duration, video_bytes: replay.size, gaps: replay.gaps.length };
}
