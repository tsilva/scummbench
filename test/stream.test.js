import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/contracts.js';
import { mediaPart, publishedReplays, replayBase } from '../web/replay-model.js';
import { preloader, windowFor } from '../web/stream.js';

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
