import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanEnv } from './process.js';

export const frameMs = 125;
export const encoding = ['-threads', '2', '-preset', 'veryfast', '-crf', '16', '-g', '96', '-sc_threshold', '0'];

// Only read the spectator's existing frames. Recording never issues an MCP
// request, waits in the input path or holds up the benchmark on encoder failure.
export function recording(directory, identity, gameTime) {
  const start = Date.parse(identity.started_at);
  const file = name => path.join(directory, name);
  let encoder, closed, journal, drained, timer, busy, stopped, failed;
  let previous, unchanged, first, count = 0, lastGood, lastProgress = -1;
  const offset = timestamp => gameTime ? gameTime() : Math.max(0, Date.parse(timestamp) - start);
  function fail() {
    if (failed) return;
    failed = true;
    clearInterval(timer);
    encoder?.kill();
    journal?.end();
    void writeFile(file('recording-error.txt'), 'Recording incomplete. Check frame availability, free space and FFmpeg with libx264.\n',
      { flag: 'wx', mode: 0o600 }).catch(() => {});
  }
  function append(event) {
    if (failed || stopped) return;
    if (!journal) {
      journal = createWriteStream(file('recording.jsonl'), { flags: 'wx', mode: 0o600 });
      drained = finished(journal).catch(fail);
      journal.write(JSON.stringify({ id: identity.run_id, game: identity.game, started: identity.started_at,
        agent: identity.label, version: identity.agent_version, ...(gameTime && { clock: 'game' }) }) + '\n');
    }
    if (journal.writableLength > 1024 * 1024) return fail();
    journal.write(JSON.stringify(event) + '\n');
  }
  function open(at) {
    first = at;
    append({ video: first });
    // One complete fragment per encoded picture makes the active file
    // snapshot-safe. Export remuxes it into a normal indexed MP4 without loss.
    encoder = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error', '-probesize', '32', '-analyzeduration', '0',
      '-threads', '1', '-f', 'image2pipe', '-framerate', String(1000 / frameMs), '-vcodec', gameTime ? 'png' : 'mjpeg', '-i', 'pipe:0',
      '-an', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264',
      ...encoding, '-tune', 'zerolatency', '-bf', '0',
      '-movflags', '+empty_moov+frag_every_frame+default_base_moof+skip_trailer', '-flush_packets', '1',
      '-n', file('recording.mp4')], { env: cleanEnv(), stdio: ['pipe', 'ignore', 'ignore'] });
    encoder.stdin.on('error', fail);
    encoder.on('error', fail);
    closed = new Promise(resolve => encoder.once('close', code => {
      if (code !== 0 || !stopped) fail();
      resolve();
    }));
  }
  async function push(frame) {
    if (!encoder.stdin.write(frame)) await once(encoder.stdin, 'drain');
    count++;
  }
  async function sample(read) {
    let frame;
    try { frame = await read(); } catch { return; }
    if (!frame || stopped || failed) return;
    if (!Buffer.isBuffer(frame)) frame = Buffer.from(frame);
    const at = Date.now() - start;
    if (!encoder) open(at);
    const target = Math.round((at - first) / frameMs);
    if (target < count) return;
    if (target - count > 480) return fail();
    if (previous && at - lastGood > 1000) append({ gap: [lastGood + frameMs, at] });
    while (count < target && !stopped && !failed) await push(previous);
    if (stopped || failed) return;
    if (!previous || !frame.equals(previous) || at - lastGood > 1000) {
      if (lastGood - unchanged > 5000) append({ idle: [unchanged, lastGood] });
      unchanged = at;
    }
    await push(frame);
    previous = frame;
    lastGood = at;
  }
  return {
    // Game time is sampled by the engine. A slow encoder must never
    // stall a turn or silently drop frames to catch up with the agent.
    fail,
    get failed() { return failed; },
    frame(png) {
      if (failed || stopped) return;
      try {
        if (!encoder) open(0);
        const frame = Buffer.from(png);
        if (!frame.length || encoder.stdin.writableLength + frame.length > 32 * 1024 * 1024) return fail();
        const at = count * frameMs;
        if (!previous || !frame.equals(previous)) {
          if (lastGood - unchanged > 5000) append({ idle: [unchanged, lastGood] });
          unchanged = at;
        }
        encoder.stdin.write(frame);
        count++;
        previous = frame;
        lastGood = at;
      } catch { fail(); }
    },
    start(read) {
      if (timer || stopped || failed) return;
      const tick = () => {
        if (!busy) busy = sample(read).catch(fail).finally(() => { busy = null; });
      };
      timer = setInterval(tick, frameMs);
      timer.unref();
      tick();
    },
    pointer(events) {
      append({ pointer: events.map(({ at, x, y, buttons }) => ({ at, x, y, buttons })) });
    },
    submit(rows) {
      for (const { timestamp, state, ...action } of rows) append({ at: offset(timestamp), action });
    },
    finish(rows, timestamp) {
      for (const { n, state, stepMs } of rows) append({ at: offset(timestamp), n, state, stepMs });
    },
    usage(event) {
      const tokens = Array.isArray(event.calls) ? ['input_tokens', 'cached_input_tokens', 'output_tokens']
        .map(key => event.calls.reduce((sum, call) => sum + call[key], 0)) : null;
      append({ at: offset(event.timestamp), cost: event.cumulative_usd ?? null, tokens });
    },
    milestones(points) {
      for (const point of points) if (point.progress > lastProgress && point.progress < 100) {
        append({ at: gameTime ? gameTime() : point.at - start, progress: point.progress, actions: point.actions, cost: point.api_equivalent_usd });
        lastProgress = point.progress;
      }
    },
    async stop() {
      if (lastGood - unchanged > 5000) append({ idle: [unchanged, lastGood] });
      stopped = true;
      clearInterval(timer);
      if (encoder) {
        const deadline = setTimeout(() => encoder.kill('SIGKILL'), 2500);
        encoder.stdin.end();
        await closed;
        clearTimeout(deadline);
      }
      if (!failed && encoder && (gameTime || Date.now() - start - lastGood < 2000)) {
        journal.end(JSON.stringify({ closed: count }) + '\n');
      } else journal?.end();
      await drained;
    },
  };
}
