import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/contracts.js';
import { mediaPart, publishedReplays, replayBase } from '../web/replay-model.js';
import { appendPlan, bindScrubber, extendStream, gapRecovery, livePlayback, liveRangeEnd, playStream, preloader, recoverStream, rewindHistory, watchBuffering, windowFor } from '../web/stream.js';

test('only active broadcasts signal live in the header', t => {
  // A browser without Media Source also exercises the transition to an error.
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
  });
  globalThis.window = {};
  for (const [finished, age, expected] of [[false, 0, true], [false, 21000, false], [true, 0, false]]) {
    const states = [];
    playStream({}, { finished, stream: { updated: Date.now() - age } },
      (_, message, live) => states.push(live), {});
    assert.deepEqual(states, [expected, false]);
  }
});

test('replay prefetch follows speed, stays bounded and respects live keyframes', () => {
  const replay = { stream: { start: 0, chunks: Array(500) } };
  assert.deepEqual(windowFor(replay, 17, 0), { first: 4, last: 9 });
  assert.deepEqual(windowFor(replay, 17, 1), { first: 4, last: 15 });
  assert.deepEqual(windowFor(replay, 17, 16), { first: 4, last: 29 });
  assert.deepEqual(windowFor(replay, 1500, 8), { first: 496, last: 499 });
  const live = { stream: { start: 492, chunks: Array(6) } };
  assert.deepEqual(windowFor(live, 0), { first: 492, last: 497 });
});

test('out-of-order responses stay behind the playhead request and seeks cancel only obsolete work', async () => {
  const reads = [];
  let wakes = 0;
  const preload = preloader(() => wakes++, (token, _, { signal }) => new Promise(resolve => {
    reads.push({ token, signal, resolve });
  }));
  const tokens = ['a', 'b', 'c', 'd', 'e'];
  const head = preload(tokens);
  assert.deepEqual(reads.map(r => r.token), tokens.slice(0, 4));
  reads[1].resolve('second');
  await Promise.resolve();
  assert.equal(preload(tokens), head);
  assert.equal(head.bytes, undefined);
  reads[0].resolve('first');
  await Promise.resolve();
  assert.equal(head.bytes, 'first');
  assert.equal(preload(tokens.slice(1)).bytes, 'second');
  assert.equal(reads.length, 5);
  preload(['e', 'f']);
  assert.ok(reads[2].signal.aborted && reads[3].signal.aborted);
  assert.equal(reads[4].signal.aborted, false);
  assert.equal(reads.length, 6);
  preload([]);
  assert.ok(reads.every(r => r.signal.aborted));
  reads[5].resolve('late');
  await Promise.resolve();
  assert.equal(wakes, 2);
});

test('hash tokens reuse immutable media, retry bypasses a bad entry and discovery stays fresh', async () => {
  const bytes = Buffer.from('synthetic media'), token = digest(bytes);
  const calls = [];
  const request = async (url, options) => {
    calls.push([url, options.cache]);
    return new Response(url.endsWith('catalog.json') ? '[]' : bytes);
  };
  await publishedReplays(request);
  await mediaPart(token, request);
  await mediaPart(token, request, { reload: true });
  assert.deepEqual(calls, [
    [replayBase + 'catalog.json', 'no-store'],
    [replayBase + token + '.mp4', 'force-cache'],
    [replayBase + token + '.mp4', 'reload'],
  ]);
  await assert.rejects(mediaPart(token, async () => new Response('bad data')));
});

test('a failed chunk retries without requesting its ready neighbor again', { timeout: 5000 }, async t => {
  const calls = [];
  let done;
  const ready = new Promise(resolve => { done = resolve; });
  const preload = preloader(() => {
    if (preload(['a', 'b']).bytes) done();
  }, async (token, _, { reload }) => {
    calls.push([token, reload]);
    if (token === 'a' && !reload) throw new Error('Bad cached entry');
    return token;
  });
  t.after(() => preload([]));
  preload(['a', 'b']);
  await ready;
  assert.equal(preload(['b']).bytes, 'b');
  assert.deepEqual(calls, [['a', false], ['b', false], ['a', true]]);
});

test('rolling updates retain paused video, receipts and timeline until the viewer advances', () => {
  const part = (start, base) => ({
    offset: 1000, stream: { start, base, chunks: Array.from({ length: 8 }, (_, i) => start + i) },
    actions: Array.from({ length: 80 }, (_, i) => ({ n: base + i + 1, at: 1000 + (base + i) * 300, state: 'done' })),
    points: [{ at: start * 3000 + 1000, progress: start }], usage: [], gaps: [], idle: [[1000, start * 3000 + 7000]],
  });
  const first = part(4, 40);
  const pointer = [[13000, 0], [24990, 1], [24990, 3], [25100, 0]].map(([at, buttons]) => ({ at, x: 5, y: 1, buttons }));
  assert.deepEqual(extendStream({ ...first, pointer: pointer.slice(0, 3) },
    { ...part(8, 80), pointer: pointer.slice(1) }).pointer, pointer);
  first.actions[79].state = 'submitted';
  let timeline = first;
  for (let i = 8; i <= 28; i += 4) {
    timeline = extendStream(timeline, part(i, i * 10));
    assert.equal(timeline.stream.start, 4);
    assert.deepEqual(timeline.stream.chunks, Array.from({ length: i + 4 }, (_, j) => j + 4));
    assert.deepEqual(windowFor(timeline, 12, 0), { first: 4, last: 8 });
    assert.equal(timeline.actions[79].state, 'done');
    assert.equal(timeline.actions.length + timeline.stream.base, i * 10 + 80);
    assert.equal(timeline.points[0].progress, 4);
    assert.deepEqual(timeline.idle, [[1000, i * 3000 + 7000]]);
  }
  assert.equal(first.actions[79].state, 'submitted');
  const live = extendStream(timeline, part(32, 320));
  assert.equal(live.stream.start, 4);
  assert.equal(live.stream.chunks.length, 36);
  assert.deepEqual(windowFor(live, 108), { first: 36, last: 39 });
  assert.deepEqual(windowFor(live, 12), { first: 4, last: 14 });
  assert.equal(live.actions[0].n, live.stream.base + 1);
  const sealed = { finished: true, stream: { start: 0, base: 0 } };
  assert.equal(extendStream(live, sealed), sealed);
});

test('buffering requires a sustained lack of playable video and clears immediately', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const video = Object.assign(new EventTarget(), { readyState: 4, paused: false });
  const badge = {}, gap = { hidden: true };
  const replay = { stream: { clock: 'game', updated: Date.now() }, duration: 6000, offset: 0 };
  const stop = watchBuffering(video, badge, gap, () => replay);
  const emit = name => video.dispatchEvent(new Event(name));
  emit('waiting');
  t.mock.timers.tick(500);
  assert.equal(badge.hidden, true);
  video.readyState = 2;
  emit('waiting');
  t.mock.timers.tick(249);
  assert.equal(badge.hidden, true);
  emit('timeupdate');
  t.mock.timers.tick(1);
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, 'Buffering video…');
  video.currentTime = 5.34;
  video.playbackRate = 16;
  video.buffered = { length: 1, start: () => 0, end: () => 5.5 };
  emit('waiting');
  assert.equal(badge.textContent, 'Buffering video…');
  video.buffered.end = () => 6;
  emit('waiting');
  assert.equal(badge.hidden, true);
  t.mock.timers.tick(250);
  assert.equal(badge.hidden, false);
  assert.equal(badge.className, 'video-live-wait');
  assert.equal(badge.textContent, 'Live · Waiting for next action');
  replay.duration = 9000;
  stop.sync();
  assert.equal(badge.hidden, true);
  t.mock.timers.tick(249);
  assert.equal(badge.hidden, true);
  t.mock.timers.tick(1);
  assert.equal(badge.hidden, false);
  assert.equal(badge.className, 'video-buffering');
  assert.equal(badge.textContent, 'Buffering video…');
  video.readyState = 3;
  emit('playing');
  assert.equal(badge.hidden, true);
  video.readyState = 1;
  for (const reason of ['paused', 'ended', 'error', 'gap']) {
    emit('waiting');
    if (reason === 'gap') gap.hidden = false;
    else video[reason] = true;
    emit('timeupdate');
    t.mock.timers.tick(400);
    assert.equal(badge.hidden, true);
    gap.hidden = true;
    video[reason] = false;
  }
  emit('waiting');
  stop();
  emit('waiting');
  t.mock.timers.tick(500);
  assert.equal(badge.hidden, true);
});

test('the live edge never spins, even when playback stalls before the next media event', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const video = Object.assign(new EventTarget(), { readyState: 2, paused: false, currentTime: 3 });
  const badge = {}, replay = { stream: { updated: Date.now() }, duration: 6000, offset: 0 };
  const stop = watchBuffering(video, badge, { hidden: true }, () => replay);
  stop.sync();
  video.currentTime = 6;
  t.mock.timers.tick(250);
  assert.equal(badge.hidden, true);
  t.mock.timers.tick(250);
  assert.equal(badge.hidden, false);
  assert.equal(badge.className, 'video-live-wait');
  replay.stream.updated -= 21000;
  stop.sync();
  assert.equal(badge.hidden, true);
  replay.stream.updated = Date.now();
  replay.finished = true;
  stop.sync();
  t.mock.timers.tick(500);
  assert.equal(badge.hidden, true);
  stop();
});

function part(n) {
  const start = Math.max(0, Math.floor((n - 1) / 4) * 4 - 4);
  return { id: 'one', offset: 0, duration: n * 3000, actions: [], points: [], usage: [], gaps: [], idle: [],
    stream: { base: 0, start, previous: n - 1, chunks: Array.from({ length: n - start }, (_, i) => start + i) } };
}

test('late viewers jump directly to the opening and keep the live duration across page changes', async () => {
  const live = part(1200), reads = [];
  live.stream.history = Array.from({ length: 149 }, (_, i) => (i + 1) * 8);
  const select = rewindHistory(live, n => {
    reads.push(n);
    const r = part(n);
    r.pointer = [{ at: r.duration - 24000, buttons: 1 }, { at: r.duration - 23900, buttons: 0 }];
    return r;
  });
  assert.equal(await select(live, 3594), live);
  assert.deepEqual(reads, []);
  const opening = await select(live, 0);
  assert.deepEqual(reads, [8, 16, 24, 32]);
  assert.equal(opening.duration, live.duration);
  assert.deepEqual(opening.stream.chunks, Array.from({ length: 32 }, (_, i) => i));
  assert.equal(await select(live, 23.99), opening);
  const next = await select(live, 24);
  assert.equal(next.stream.start, 8);
  assert.deepEqual(next.pointer[0], { at: 24000, buttons: 1 });
  assert.deepEqual(reads, [8, 16, 24, 32, 40]);
  assert.equal((await select(live, 0)).stream.start, 0);
  assert.equal(reads.length, 5);
  const grown = extendStream(live, { ...part(1201), stream: { ...part(1201).stream, history: [...live.stream.history, 1200] } });
  assert.equal((await select(grown, 0)).duration, grown.duration);
  const final = { ...live, finished: true };
  assert.equal(await select(final, 0), final);
});

test('rewind rejects unrelated indexes, retries failed seeks and does not wait for speculative pages', async () => {
  const live = part(40);
  live.stream.history = [8, 16, 24, 32];
  for (const change of [{ id: 'other' }, { duration: 48000 }, { finished: true }]) {
    const select = rewindHistory(live, n => ({ ...part(n), ...change }));
    await assert.rejects(select(live, 0), /Invalid/);
  }
  let fail = true;
  const select = rewindHistory(live, async n => {
    if (n > 8) return new Promise(() => {});
    if (fail) throw new Error('offline');
    return part(8);
  });
  await assert.rejects(select(live, 0), /offline/);
  fail = false;
  assert.equal((await select(live, 0)).stream.start, 0);
});

test('older linked broadcasts can rewind to zero and cancel a superseded seek', async () => {
  const live = part(28);
  const controller = new AbortController();
  const select = rewindHistory(live, n => { controller.abort(); return part(n); });
  assert.equal(await select(live, 0, controller.signal), undefined);
  const opening = await select(live, 0);
  assert.deepEqual(opening.stream.chunks, Array.from({ length: 28 }, (_, i) => i));
});

test('a suspended viewer bridges missing groups in batches and rejects unrelated history', async () => {
  const old = part(8), replay = part(28);
  assert.throws(() => extendStream(old, replay), /Missing/);
  const pending = { replay, cursor: replay };
  await assert.rejects(recoverStream(old, pending, () => false, n => ({ ...part(n), id: 'two' })), /Invalid/);
  assert.equal(await recoverStream(old, pending, () => true, part), undefined);
  const first = await recoverStream(old, pending, () => false, part);
  assert.equal(first.cursor.duration, 60000);
  const second = await recoverStream(old, first, () => false, part);
  const joined = extendStream(old, second.replay);
  assert.equal(joined.duration, replay.duration);
  assert.deepEqual(joined.stream.chunks, Array.from({ length: 28 }, (_, i) => i));
});

test('rejoining a partial group after a rewind includes its keyframe and skips unrelated media', async () => {
  const r = { offset: 975, duration: 216975,
    stream: { start: 60, chunks: Array.from({ length: 12 }, (_, i) => String(i + 60)) } };
  const buffered = { length: 1, start: () => 180, end: () => 201 };
  // The decoder last processed [180,192). It cannot continue from [192,201)
  // even though those frames are still buffered from before the rewind.
  const plan = appendPlan(r, buffered, 60, 71, 63);
  assert.deepEqual(plan, { tokens: ['64', '65', '66', '67'], together: 4, part: 67 });
  assert.deepEqual(appendPlan(r, buffered, 60, 71, 66),
    { tokens: ['67', '68', '69', '70'], together: 1, part: 67 });
  assert.deepEqual(appendPlan(r, { ...buffered, end: () => 204 }, 60, 71, 63),
    { tokens: ['68', '69', '70', '71'], together: 1, part: 68 });
  const reads = new Map();
  const preload = preloader(() => {}, token => new Promise(resolve => reads.set(token, resolve)));
  const combine = () => preload(plan.tokens, plan.together).bytes;
  assert.equal(combine(), undefined);
  for (const n of [67, 64, 66, 65]) {
    assert.equal(combine(), undefined);
    reads.get(String(n))(Uint8Array.of(n).buffer);
    await Promise.resolve();
  }
  assert.deepEqual([...combine()], [64, 65, 66, 67]);
  preload([]);
});

test('new live chunks cannot move a playing thumb backwards or extend past available media', () => {
  const slider = { min: '84000', max: '105000', value: '99000' };
  let fraction = 15 / 21;
  for (let at = 99000; at <= 132000; at += 250) {
    const duration = 108000 + 3000 * Math.floor((at - 99000) / 3000);
    const end = liveRangeEnd(slider, at, duration);
    const next = (at - slider.min) / (end - slider.min);
    assert.ok(next >= fraction && end >= at && end <= duration);
    Object.assign(slider, { value: String(at), max: String(end) });
    fraction = next;
  }
  assert.equal(liveRangeEnd(slider, 90000, 141000), 141000);
});

test('scrubbing previews intermediate positions and seeks once on release', () => {
  const slider = { value: '8000', setPointerCapture(id) { assert.equal(id, 7); } };
  const seeks = [], previews = [];
  const preview = bindScrubber(slider, at => seeks.push(at), () => previews.push(preview()));
  const pointer = { pointerId: 7, isPrimary: true, button: 0 };
  slider.onpointerdown(pointer);
  for (const ms of [7000, 5500, 4020]) {
    slider.value = String(ms);
    slider.oninput();
  }
  assert.deepEqual(previews, [7000, 5500, 4020]);
  assert.deepEqual(seeks, []);
  slider.onpointerup(pointer);
  slider.onlostpointercapture(pointer);
  assert.deepEqual(seeks, [4020]);
  assert.equal(preview(), null);
  slider.onpointerdown(pointer);
  slider.value = '2500';
  slider.oninput();
  slider.onpointercancel({ ...pointer, type: 'pointercancel' });
  assert.equal(preview(), null);
  slider.value = '3700';
  slider.oninput();
  assert.deepEqual(seeks, [4020, 3700]);
});

test('retry only a sustained blocking gap, once per group until playback recovers', () => {
  const recover = gapRecovery();
  const video = { readyState: 2, paused: false, currentTime: 224.94 };
  assert.equal(recover(video, undefined, 0), undefined);
  assert.equal(recover(video, 78, 4000), undefined);
  assert.equal(recover(video, 75, 8000), undefined);
  assert.equal(recover(video, 75, 10999), undefined);
  assert.equal(recover(video, 75, 11000), 72);
  assert.equal(recover(video, 72, 15000), undefined);
  assert.equal(recover(video, 75, 22000), undefined);
  assert.equal(recover({ ...video, readyState: 4 }, 75, 23000), undefined);
  assert.equal(recover({ ...video, paused: true }, 75, 28000), undefined);
  assert.equal(recover(video, 75, 32000), undefined);
  assert.equal(recover(video, 75, 35000), 72);
});

test('a live viewer starts once at 1× even if new chunks arrive before playback', () => {
  const r = { stream: { start: 4 }, offset: 100, duration: 24100, finished: false };
  let plays = 0;
  const video = { currentTime: 0, async play() { plays++; } };
  const mode = livePlayback(video, r);
  assert.equal(mode.following, false);
  assert.equal(mode.startAt, 18);
  assert.equal(video.playbackRate, 1);
  const ranges = { length: 1, start: () => 12, end: () => 21 };
  mode.startIfReady(ranges);
  assert.equal(plays, 0);
  r.duration += 12000;
  ranges.end = () => 24;
  mode.startIfReady(ranges);
  assert.equal(plays, 1);
  assert.equal(video.currentTime, 18);
  assert.equal(mode.startAt, null);
  video.currentTime = 36;
  ranges.end = () => 36;
  mode.startIfReady(ranges);
  assert.equal(plays, 1);
  assert.equal(video.currentTime, 36);
  assert.equal(mode.following, false);
  assert.equal(video.playbackRate, 1);
});

test('only an explicit live jump follows at maximum speed, and rewind restores the selection', () => {
  const r = { stream: { start: 0 }, offset: 100, duration: 24100, finished: false };
  const video = { currentTime: 18 };
  const mode = livePlayback(video, r);
  mode.leave();
  assert.equal(mode.startAt, null);
  video.currentTime = 4;
  assert.equal(video.playbackRate, 1);
  mode.choose(2);
  assert.equal(video.playbackRate, 2);
  r.duration += 12000;
  assert.equal(mode.following, false);
  assert.equal(video.playbackRate, 2);
  assert.equal(mode.join(r), 30100);
  assert.equal(mode.following, true);
  assert.equal(video.playbackRate, 16);
  video.currentTime = 35;
  assert.equal(mode.join(r), 35100);
  mode.leave();
  assert.equal(video.playbackRate, 2);
  video.currentTime = 36;
  assert.equal(mode.following, false);
  assert.equal(video.playbackRate, 2);
  mode.join(r);
  mode.choose(0.5);
  assert.equal(video.playbackRate, 16);
  r.finished = true;
  mode.leave();
  assert.equal(mode.following, false);
  assert.equal(video.playbackRate, 0.5);
  assert.equal(livePlayback(video, r).following, false);
  assert.equal(livePlayback(video, r).startAt, null);
  assert.equal(video.playbackRate, 1);
});

test('infinity skips marked idle time at 1× and resumes after live follow', () => {
  const replay = { offset: 0, duration: 30000, stream: { start: 0 } };
  const video = { currentTime: 3 };
  const mode = livePlayback(video, replay);
  const target = () => mode.idleTarget(3000, [[1000, 10000]]);
  assert.equal(target(), undefined);
  mode.choose(8);
  mode.choose('idle');
  assert.equal(video.playbackRate, 1);
  assert.equal(target(), 9500);
  assert.equal(mode.idleTarget(3000, []), undefined);
  for (const at of [1000, 2000, 9500, 11000]) {
    assert.equal(mode.idleTarget(at, [[1000, 10000]]), undefined);
  }
  for (const flag of ['paused', 'seeking']) {
    video[flag] = true;
    assert.equal(target(), undefined);
    video[flag] = false;
  }
  mode.join(replay);
  assert.equal(video.playbackRate, 16);
  assert.equal(target(), undefined);
  mode.leave();
  assert.equal(video.playbackRate, 1);
  assert.equal(target(), 9500);
  mode.choose(1);
  assert.equal(target(), undefined);
});

test('a click or End key on an already full scrubber can still follow live', () => {
  const slider = { value: '8000', max: '8000', setPointerCapture() {} };
  const seeks = [];
  bindScrubber(slider, at => seeks.push(at), () => {});
  const pointer = { pointerId: 7, isPrimary: true, button: 0 };
  slider.onpointerdown(pointer);
  slider.onpointerup({ ...pointer, type: 'pointerup' });
  slider.onlostpointercapture(pointer);
  assert.deepEqual(seeks, [8000]);
  slider.onkeydown({ key: 'End', preventDefault() {} });
  assert.deepEqual(seeks, [8000, 8000]);
});
