import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { cleanEnv } from './process.js';

const limit = 12 * 1024 * 1024; // leave room for base64 on the 24 MiB transport
const text = data => ({ type: 'text', text: JSON.stringify(data) });
const failure = (error, history) => ({ isError: true, content: [text({ error, ...history })] });

export const observeTool = {
  name: 'observe', annotations: { readOnlyHint: true },
  description: 'Read recent game time without advancing. No arguments returns the current image. Use at_ms for one past image or from_ms and optional to_ms (exclusive, defaults to now_ms) for a range. Default 2 fps. Up to 64 PNG frames or one embedded MP4 for video-capable clients. Times in virtual ms since the opening image. See act timing or session status for bounds.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    at_ms: { type: 'integer', minimum: 0 }, from_ms: { type: 'integer', minimum: 0 },
    to_ms: { type: 'integer', minimum: 0 }, fps: { type: 'number', minimum: 0.5, maximum: 8 },
    format: { type: 'string', enum: ['frames', 'video'] }
  } }
};

export function validObservation(args) {
  return args && typeof args === 'object' && !Array.isArray(args)
    && Object.keys(args).every(key => Object.hasOwn(observeTool.inputSchema.properties, key))
    && ['at_ms', 'from_ms', 'to_ms'].every(key => args[key] === undefined ||
      (Number.isSafeInteger(args[key]) && args[key] >= 0))
    && (args.format === undefined || ['frames', 'video'].includes(args.format))
    && (args.fps === undefined || (Number.isFinite(args.fps) && args.fps >= 0.5 && args.fps <= 8))
    && (args.from_ms !== undefined ? args.at_ms === undefined :
      args.to_ms === undefined && args.fps === undefined && args.format !== 'video');
}

// Feed one bounded batch at a time. Never start an encoder on the action path.
async function mp4(frames, fps) {
  const child = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'pipe',
    '-f', 'image2pipe', '-framerate', String(fps), '-vcodec', 'png', '-i', 'pipe:0', '-an',
    '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264',
    '-threads', '2', '-preset', 'veryfast', '-tune', 'zerolatency', '-crf', '16',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'],
  { env: cleanEnv(), stdio: ['pipe', 'pipe', 'ignore'], timeout: 30000, killSignal: 'SIGKILL' });
  const done = once(child, 'close').catch(() => [1]);
  const chunks = [];
  let size = 0;
  child.stdout.on('data', chunk => {
    size += chunk.length;
    if (size > limit) child.kill();
    else chunks.push(chunk);
  });
  try {
    await pipeline(frames, child.stdin);
    if ((await done)[0] !== 0 || !size || size > limit) throw Error('Encoding failed');
    return Buffer.concat(chunks).toString('base64');
  } finally {
    if (child.exitCode == null) child.kill();
    await done;
  }
}

export async function observeHistory({ frame, overlay, session }, args) {
  const history = frame.history;
  if (!validObservation(args)) return failure('Invalid observation arguments', history);
  const { from_ms, at_ms, format = 'frames', fps = 2 } = args;
  const point = from_ms === undefined;
  if (!history && (!point || at_ms !== undefined)) return failure('This ScummWEB version lacks frame history');
  const now = history?.now_ms;
  const start = point ? at_ms ?? now : from_ms;
  const end = args.to_ms ?? now;
  if (history && (start < history.earliest_ms || start > now || (!point && (end > now || start >= end))))
    return failure('Requested time outside the available history or empty range', history);
  const count = point ? 1 : Math.ceil((end - start) * fps / 1000);
  if (count > (format === 'video' ? 480 : 64)) return failure('Shorten the range or reduce fps', history);
  const times = Array.from({ length: count }, (_, i) => point ? start : start + Math.floor(i * 1000 / fps));
  const info = { ...history, format, ...(point ? { at_ms: start } : { from_ms, to_ms: end, fps }), sample_ms: [] };
  async function* frames() {
    // At the live edge include the exact parked image, even between samples.
    if (point && start === now) {
      if (history) info.sample_ms.push(now);
      yield Buffer.from((overlay ?? frame).png);
      return;
    }
    const batch = Math.max(1, Math.min(8, Math.floor(limit / (frame.width * frame.height * 3))));
    for (let i = 0; i < times.length; i += batch) {
      const requested = times.slice(i, i + batch);
      const samples = await session.readFrames(requested);
      if (samples.length !== requested.length) throw Error('Incomplete history');
      for (const sample of samples) {
        info.sample_ms.push(sample.ms);
        yield Buffer.from(sample.png);
      }
    }
  }
  const media = [];
  try {
    if (format === 'video') {
      const blob = await mp4(frames(), fps);
      media.push({ type: 'resource', resource: {
        uri: 'scummbench://history/' + from_ms + '-' + end + '.mp4', mimeType: 'video/mp4', blob
      } });
    } else {
      let size = 0;
      for await (const png of frames()) {
        size += png.length;
        if (size > limit) return failure('Images exceed reply limit. Shorten the range or reduce fps', history);
        media.push({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
      }
    }
  } catch {
    return failure(format === 'video' ? 'Clip unavailable. Check FFmpeg or try a shorter range or frames'
      : 'Frame history unavailable. Check session status', history);
  }
  return { content: [text(info), ...media] };
}
