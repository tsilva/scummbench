import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { replaySeries } from '../web/chart.js';
import { broadcast } from '../src/broadcast.js';
import { headlessLive } from '../src/headless-live.js';
import { digest } from '../src/contracts.js';
import { encoding } from '../src/recording.js';
import { publishReplay } from '../src/replay-upload.js';
import { broadcasting, mediaPart, openPublished, publishedReplays, streamIndex, validateStream } from '../web/replay-model.js';
import { rewindHistory, windowFor } from '../web/stream.js';

const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264');
async function folder(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bench-cast-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function storage() {
  const objects = new Map();
  const request = async url => new Response(objects.get('replays/' + url.split('/').at(-1)).body);
  async function send(method, key, body, headers) {
    const item = objects.get(key);
    if (method === 'PUT') {
      if (item && headers['If-Match'] !== item.etag) return { status: 412 };
      if (!item) assert.equal(headers['If-None-Match'], '*');
      const etag = '"' + digest(body).slice(0, 32) + '"';
      objects.set(key, { etag, body, headers: { 'content-type': headers['Content-Type'],
        'content-length': body.length, 'cache-control': headers['Cache-Control'],
        'x-amz-meta-sha256': headers['x-amz-meta-sha256'] } });
      return { status: 200, etag };
    }
    return item ? { status: 200, ...item } : { status: 404 };
  }
  return { send, request, objects };
}

test('stream window starts at a keyframe and stale runs disappear from Live', () => {
  const r = { stream: { start: 4, chunks: Array(7) } };
  assert.deepEqual(windowFor(r, 33), { first: 8, last: 10 });
  assert.deepEqual(windowFor(r, 0), { first: 4, last: 10 });
  assert.deepEqual(windowFor(r, 0, 0), { first: 4, last: 8 });
  assert.equal(broadcasting({ updated: 500 }, 550), true);
  assert.equal(broadcasting({ updated: 500 }, 20500), false);
  assert.equal(broadcasting({ updated: 500, finished: true }, 550), false);
  assert.equal(broadcasting({ finished: false }), false);
});

test('headless live capture publishes before stop, excludes key text and seals the last chunk',
  { skip: !ffmpeg, timeout: 20000 }, async t => {
    const dir = await folder(t);
    const image = color => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':size=160x100',
      '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-']);
    const png = image('black'), bright = image('white');
    const run = { id: randomUUID(), game: 'queen', started: new Date(Date.now() - 90000).toISOString() };
    const prior = process.env.SCUMMBENCH_LIVE_CAPTURE;
    process.env.SCUMMBENCH_LIVE_CAPTURE = '1';
    const live = headlessLive(dir, 'Synthetic Agent', run);
    if (prior === undefined) delete process.env.SCUMMBENCH_LIVE_CAPTURE;
    else process.env.SCUMMBENCH_LIVE_CAPTURE = prior;
    let stopped = false;
    t.after(() => stopped ? undefined : live.stop());
    const sampled = [];
    const session = { async readFrames(times) {
      sampled.push(...times);
      return times.map(ms => ({ ms, png: ms % 250 ? bright : png }));
    } };
    const pointer = [{ at: 2950, x: 15, y: 40, buttons: 1 }, { at: 3120, x: 35, y: 40, buttons: 0 }];
    const capture = (now_ms, events = []) => live.capture(session, { png, history: { now_ms, earliest_ms: 0 }, pointer: events });
    await capture(0);
    live.usage({ calls: [], cumulative_usd: 0 });
    live.usage({ calls: [{ model: 'secret', input_tokens: 120, cached_input_tokens: 60, output_tokens: 4 }], cumulative_usd: 0.02 });
    live.observe(png);
    live.submit([{ type: 'key', key: 'secret', duration: 130 }, { type: 'wait', ms: 7500, duration: 7500 }], 0, 1);
    await capture(178);
    await capture(7678, pointer.map(event => ({ ...event, extra: 'secret' })));
    live.observe(png, ['executed', 'executed'], undefined, { action_end_ms: [178, 7678] });
    live.progress({ points: [{ progress: 5 }] });
    await delay(500);
    const { send, request, objects } = storage();
    let calls = 0;
    await broadcast(dir, async file => {
      if (!calls++) throw new Error('Temporary outage');
      const result = await publishReplay(file, send);
      assert.equal(result.unchanged, false);
      assert.equal((await publishReplay(file, send)).unchanged, true);
      const [row] = await publishedReplays(request);
      if (!stopped) {
        assert.deepEqual((await openPublished(row, request)).replay.pointer, pointer.slice(0, 1));
        assert.ok(broadcasting(row));
        await delay(400);
        live.submit([{ type: 'wait', ms: 250, duration: 250 }], 2, 2);
        await capture(7928);
        live.observe(png);
        live.closing();
        await live.stop();
        stopped = true;
      }
    }, run.id);
    const [row] = await publishedReplays(request);
    const { replay } = await openPublished(row, request);
    assert.ok(row.finished);
    assert.deepEqual(replay.pointer, pointer);
    assert.equal(replay.stream.clock, 'game');
    assert.equal(replay.offset, 0);
    assert.equal(replay.duration, 65 * 125);
    // A black opening and closing screen must not conceal the animation
    // between agent observations. Decode the actual published bytes.
    const input = Buffer.concat(await Promise.all([replay.video, ...replay.stream.chunks]
      .map(async hash => Buffer.from(await mediaPart(hash, request)))));
    const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', '-', '-vf', 'scale=1:1', '-pix_fmt', 'gray',
      '-f', 'rawvideo', '-'], { input });
    assert.deepEqual([...pixels].map(v => v > 128), Array.from({ length: 65 }, (_, i) => i % 2 === 1));
    assert.deepEqual(sampled, Array.from({ length: 63 }, (_, i) => (i + 1) * 125));
    assert.deepEqual(replay.actions.map(a => [a.at, a.stepMs, a.received]),
      [[0, 0, 7678], [0, 178, 7678], [7678, 0, 7928]]);
    assert.equal(replay.points[0].at, 7678);
    assert.throws(() => validateStream({ ...replay, stream: { ...replay.stream, clock: 'other' } }));
    assert.throws(() => validateStream({ ...replay, stream: { ...replay.stream, updated: 1 } }));
    assert.equal(replay.stream.chunks.length, 3);
    assert.equal(replay.stream.chunks.length, Math.ceil((replay.duration - replay.offset) / 3000));
    assert.equal(replay.actions[0].state, 'done');
    assert.equal(replay.points[0].progress, 5);
    assert.equal(replay.points[0].cost, 0.02);
    assert.deepEqual(replaySeries(replay).token_breakdown, [120, 60, 4]);
    assert.throws(() => validateStream({ ...replay, stream: { ...replay.stream, raw: true } }));
    for (const [key, { body }] of objects) if (key.endsWith('.json')) assert.ok(!body.includes('secret'));
    await broadcast(dir, () => assert.fail('Unexpected duplicate'));
  });

test('late joins and final replay decode from the same immutable parts, with exact or short tails',
  { skip: !ffmpeg }, async t => {
    for (const frames of [240, 243]) {
      const dir = await folder(t);
      const journal = path.join(dir, 'recording.jsonl');
      const id = randomUUID(), started = new Date().toISOString();
      await writeFile(journal, JSON.stringify({ id, started, game: 'queen' }) + '\n{"video":10}\n');
      const baseline = { at: 0, tokens: [0, 0, 0], cost: 0 };
      await appendFile(journal, [baseline,
        { at: 10, tokens: [100, 50, 5], cost: 0.01 },
        { at: 500, progress: 1, actions: 0, cost: 0.01 },
        { at: 500, tokens: [10, 0, 1], cost: 0.02 },
        { at: 1000, progress: 2, actions: 0, cost: 0.02 },
        { at: 25000, tokens: [50, 40, 4], cost: 0.03 },
      ].map(row => JSON.stringify(row) + '\n').join(''));
      const video = path.join(dir, 'recording.mp4');
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x100:rate=8',
        '-frames:v', String(frames), '-pix_fmt', 'yuv420p', '-c:v', 'libx264', ...encoding, '-bf', '0',
        '-movflags', '+empty_moov+frag_every_frame+default_base_moof+skip_trailer', video]);
      const { request, send } = storage();
      let count = 0, checkpoint;
      const decode = async (replay, first) => {
        const input = Buffer.concat(await Promise.all([replay.video, ...replay.stream.chunks.slice(first - replay.stream.start)]
          .map(async hash => Buffer.from(await mediaPart(hash, request)))));
        return execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', '-', '-f', 'rawvideo', '-'], {
          input, maxBuffer: 8000000 }).length / 24000;
      };
      await broadcast(dir, async file => {
        await publishReplay(file, send);
        const [row] = await publishedReplays(request);
        const { replay } = await openPublished(row, request);
        if (!count) {
          const corrupt = await readFile(file);
          corrupt[corrupt.length - 1] ^= 1;
          await writeFile(file, corrupt);
          await assert.rejects(publishReplay(file, send), /Corrupt chunk/);
          await assert.rejects(mediaPart(row.video, async () => new Response(corrupt)));
        }
        if (++count === 8) checkpoint = row.index;
        if (count === 10) {
          assert.equal(replay.stream.start, 4);
          const series = replaySeries(replay);
          assert.deepEqual(series.token_breakdown, [160, 90, 10]);
          assert.equal(series.tokens, 170);
          assert.equal(series.api_equivalent_usd, 0.03);
          assert.deepEqual(series.points.map(p => p.tokens), [105, 116]);
          assert.equal(replaySeries({ ...replay, usage: replay.usage.slice(1) }).tokens, null);
          assert.equal(replaySeries({ ...replay, usage: [baseline, { at: 1, cost: null, tokens: null }] }).tokens, null);
          assert.deepEqual(replay.stream.history, [checkpoint]);
          for (const history of [[], ['bad'], [checkpoint, checkpoint]]) {
            assert.throws(() => validateStream({ ...replay, stream: { ...replay.stream, history } }));
          }
          const select = rewindHistory(replay, token => streamIndex(token, request));
          const opening = await select(replay, 0);
          assert.equal(opening.stream.start, 0);
          assert.equal(opening.duration, row.duration);
          assert.equal(await decode(opening, 0), 240);
          const { first } = windowFor(replay, 29);
          assert.equal(await decode(replay, first), 48);
          await appendFile(journal, JSON.stringify({ closed: frames }) + '\n');
        }
        if (row.finished) {
          assert.equal(row.duration, 10 + frames * 125);
          assert.equal(await decode(replay, 0), frames);
        }
      }, id);
      assert.equal(count, 11);
    }
  });
