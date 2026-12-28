import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, rename, rm, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { boundedFile, digest, requireThat } from './contracts.js';
import { SetupError } from './local-run.js';
import { cleanEnv, commandArguments } from './process.js';
import { timeline } from './replay.js';
import { historyParts, maxIndex, runId, through, validateStream } from '../web/replay-model.js';

// Consume complete boxes only. An active writer may be halfway through
// either the size header or the payload when we reach the end of the file.
async function readGroup(file, start, types) {
  const size = (await file.stat()).size;
  const header = Buffer.alloc(8);
  let end = start;
  for (const type of types) {
    if (end + 8 > size) return;
    requireThat((await file.read(header, 0, 8, end)).bytesRead === 8, 'Short read');
    const n = header.readUInt32BE();
    requireThat(header.toString('utf8', 4) === type && n >= 8 && end + n - start <= 16777216, 'Invalid video');
    if (end + n > size) return;
    end += n;
  }
  const bytes = Buffer.alloc(end - start);
  requireThat((await file.read(bytes, 0, bytes.length, start)).bytesRead === bytes.length, 'Short read');
  return bytes;
}

function packet(index, init, chunk) {
  requireThat(index.length <= maxIndex, 'Broadcast index too large');
  const header = Buffer.alloc(48);
  header.write('SCUMML01');
  header.writeUInt32BE(index.length, 8);
  header.write(digest(index), 12, 'hex');
  header.writeUInt32BE(init.length, 44);
  return Buffer.concat([header, index, init, chunk]);
}

function manifest({ clock, ...replay }, init, size, hashes, previous, history) {
  const { actions, points, usage, gaps, idle, finished, duration, started } = replay;
  const start = finished ? 0 : Math.max(0, Math.floor((hashes.length - 1) / 4) * 4 - 4);
  const base = start ? Math.max(0, through(actions, replay.offset + start * 3000 - 1) - 80) : 0;
  // The engine can run ahead of wall time or stay parked on a decision.
  const updated = clock === 'game' ? Date.now() : Date.parse(started) + duration;
  const stream = { start, chunks: hashes.slice(start), previous, updated, base, ...(clock && { clock }) };
  if (!finished && history) stream.history = history;
  // Milestones and metered deltas start at the run baseline, independently
  // of the rotating video window. Late viewers need both for budget charts.
  const ranges = rows => finished ? rows : rows.filter(row => row[1] >= duration - 24000);
  // Keep the state preceding the window, including any ripple still
  // visible at its start. Never split events sharing a timestamp.
  const pointer = replay.pointer;
  if (!finished && pointer) {
    const seed = pointer[through(pointer, replay.offset + start * 3000 - 301) - 1];
    if (seed) replay.pointer = pointer.slice(through(pointer, seed.at - 1));
  }
  return Buffer.from(JSON.stringify(validateStream({ ...replay, size, video: digest(init), stream,
    actions: actions.slice(base), points, usage, gaps: ranges(gaps), idle: ranges(idle) })));
}

async function save(file, data) {
  const temp = file + '.' + randomUUID();
  await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
  try { await rename(temp, file); }
  finally { await rm(temp, { force: true }); }
}

// Waiting for an agent can take longer than the media timeout. Only
// a fresh heartbeat from the same headless producer extends that wait.
async function activeProducer(directory, id) {
  try {
    const file = path.join(directory, 'headless.json');
    const info = await lstat(file);
    if (!info.isFile() || Math.abs(Date.now() - info.mtimeMs) >= 10000) return false;
    const meta = JSON.parse(await boundedFile(file, 1024 * 1024));
    if (!meta.live || meta.run.recording !== 'recording' || (id && meta.run.id !== id)) return false;
    if (await lstat(path.join(directory, 'recording-error.txt')).catch(() => null)) return false;
    const log = await open(path.join(directory, 'recording.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const header = Buffer.alloc(1024);
      await log.read(header);
      const capture = JSON.parse(header.toString().split('\n', 1)[0]);
      return capture.clock === 'game' && capture.id === meta.run.id;
    } finally { await log.close(); }
  } catch { return false; }
}

async function openMedia(directory, id) {
  // FFmpeg may need several frames before it creates the output file.
  for (let i = 0; ; i++) {
    try { return await open(path.join(directory, 'recording.mp4'), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (e) {
      if (e.code !== 'ENOENT' || (i >= 40 && i % 40 === 0 && !await activeProducer(directory, id))) throw e;
      await delay(250);
    }
  }
}

// One explicit operator process per run. A failed PUT leaves the exact packet
// for idempotent retry. Rebuild the hash list from local media on restart.
export async function broadcast(directory, publish, expectedId) {
  const file = name => path.join(directory, name);
  const pending = file('.pending.live.scummreplay'), receipt = file('.broadcast.json');
  const media = await openMedia(directory, expectedId);
  const hashes = [];
  let previous = null, sent = 0, frames = 0, init, chunk, size, history = [];
  try {
    try {
      const state = JSON.parse(await boundedFile(receipt, maxIndex));
      requireThat(!expectedId || state.id === expectedId, 'Wrong recording');
      if (state.finished) return;
      previous = state.index;
      history = state.history;
      sent = state.frames;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    let idle = Date.now(), journalSize = -1, bytes = 0;
    const parts = [];
    for (;;) {
      if (!init) {
        init = await readGroup(media, 0, ['ftyp', 'moov']);
        size = init?.length;
      }
      // Read the journal size before the media so a concurrent close will
      // either include every last frame or wake the next pass.
      const current = init && (await stat(file('recording.jsonl'))).size;
      while (init && parts.length < 24) {
        const part = await readGroup(media, size + bytes, ['moof', 'mdat']);
        if (!part) break;
        parts.push(part);
        bytes += part.length;
      }
      const total = frames + parts.length;
      // A partial tail is only publishable after the journal is sealed.
      const replay = init && (parts.length === 24 || current !== journalSize)
        ? await timeline(directory, total, null, true) : null;
      journalSize = current;
      if (parts.length < 24 && !replay?.finished) {
        if (Date.now() - idle >= 60000) {
          requireThat(await activeProducer(directory, expectedId),
            'No new complete chunk for one minute');
          idle = Date.now();
        }
        await delay(250);
        continue;
      }
      idle = Date.now();
      requireThat(!expectedId || replay.id === expectedId, 'Wrong recording');
      if (parts.length) {
        chunk = Buffer.concat(parts);
        size += bytes;
        frames = total;
        parts.length = 0;
        bytes = 0;
        hashes.push(digest(chunk));
      }
      if (frames < sent || frames === sent && !replay.finished) continue;
      const index = manifest(replay, init, size, hashes, previous, history);
      // A receipt may already exist for a pending packet after a crash.
      let data = packet(index, init, chunk);
      try {
        const saved = await boundedFile(pending, maxIndex + 16777216 + 65584);
        if (saved.toString('hex', 12, 44) !== previous) {
          const prior = validateStream(JSON.parse(saved.subarray(48, 48 + saved.readUInt32BE(8))));
          requireThat(prior.id === replay.id && prior.duration === replay.duration && prior.video === digest(init) &&
            prior.stream.previous === previous && prior.stream.chunks.at(-1) === hashes.at(-1), 'Wrong pending packet');
          data = saved;
        }
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      await save(pending, data);
      for (let attempt = 0; ; attempt++) {
        try { await publish(pending, replay.id); break; }
        catch (error) {
          if (attempt === 4) throw error;
          await delay(1000 * 2 ** attempt);
        }
      }
      previous = data.toString('hex', 12, 44);
      sent = frames;
      // Reuse every complete 24s index as a seek target, including on retry.
      // Legacy receipts continue publishing the original linked indexes.
      const { finished, stream } = JSON.parse(data.subarray(48, 48 + data.readUInt32BE(8)));
      history = stream.history;
      if (frames % (24 * historyParts) === 0) history?.push(previous);
      await save(receipt, JSON.stringify({ id: replay.id, frames, index: previous, finished, history }));
      await rm(pending);
      if (finished) return;
      idle = Date.now();
      journalSize = -1;
    }
  } finally { await media.close(); }
}

export async function broadcastCommand(args) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: { run: string, publisher: string, list: { type: 'boolean' } } });
  if (values.list) {
    requireThat(!values.run && !values.publisher, 'List takes no arguments');
    const { recordings } = await import('./replay-download.js');
    for (const { id, game, directory } of (await recordings()).values()) {
      try {
        const video = await lstat(path.join(directory, 'recording.mp4')).catch(() => null);
        if ((video?.isFile() && Date.now() - video.mtimeMs < 20000) || await activeProducer(directory, id))
          console.log(id, game);
      } catch { /* No live capture for this run. */ }
    }
    return;
  }
  const argv = commandArguments(values.publisher);
  const id = runId.test(values.run) ? values.run : null;
  const directory = id ? (await (await import('./replay-download.js')).recordings()).get(id)?.directory
    : values.run && path.resolve(values.run);
  if (!directory) throw new SetupError('Select one recording by UUID or directory. Use broadcast --list to find active captures.');
  const recording = await lstat(path.join(directory, 'recording.jsonl')).catch(() => null);
  if (!recording?.isFile()) throw new SetupError('No capture. Start a new session with SCUMMBENCH_LIVE_CAPTURE=1.');
  let first = true;
  await broadcast(directory, (file, run) => new Promise((resolve, reject) => {
    const child = spawn(argv[0], [...argv.slice(1), file], { env: cleanEnv(), stdio: 'ignore', timeout: 120000 });
    child.on('error', reject);
    child.once('close', code => {
      if (code !== 0) return reject(new SetupError('Broadcast upload failed. Retry with the same run.'));
      if (first) {
        first = false;
        console.log('https://scummbench.tsilva.eu/replays.html?run=' + run);
      }
      resolve();
    });
  }), id);
}
