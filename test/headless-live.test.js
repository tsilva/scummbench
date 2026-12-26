import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startDashboard } from '../src/dashboard.js';
import { headlessLive, liveFrames } from '../src/headless-live.js';
import { recordings } from '../src/replay-download.js';

const png = id => Buffer.from('89504e470d0a1a0a' + id, 'hex');

test('only watchers request previews and the bounded burst yields to the latest observation', () => {
  let now = 0;
  const stream = liveFrames(() => now);
  stream.observe(png('00'));
  assert.equal(stream.beginStep(), undefined);
  assert.deepEqual(stream.read(), png('00'));
  const push = stream.beginStep();
  for (let i = 1; i <= 8; ++i) push(png('0' + i));
  stream.observe(png('ff'));
  assert.deepEqual(stream.read(), png('01'));
  assert.deepEqual(stream.read(), png('01')); // another viewer sees the same frame
  now = 625;
  assert.deepEqual(stream.read(), png('06'));
  now = 750;
  assert.deepEqual(stream.read(), png('ff'));
  now += 1501;
  assert.equal(stream.beginStep(), undefined);
});

test('headless sessions stream only their own sanitized activity until closed, then expose replay under the same ID',
  { timeout: 10000 }, async t => {
    const store = await mkdtemp(path.join(tmpdir(), 'bench-headless-live-'));
    const dashboard = startDashboard({ runsDirectory: store, registryDirectory: path.join(store, 'registry') });
    const running = new Set();
    t.after(async () => {
      await Promise.all([...running].map(channel => channel.stop()));
      dashboard.close();
      await rm(store, { recursive: true, force: true });
    });
    await once(dashboard, 'listening');
    const base = 'http://127.0.0.1:' + dashboard.address().port + '/api/';
    const options = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
    const catalog = async () => (await fetch(base + 'replays', options)).json();
    const sessions = [];
    for (const slot of ['001', '002']) {
      const dir = path.join(store, slot);
      await mkdir(dir);
      const run = { id: randomUUID(), game: 'sky', directory: slot, started: new Date().toISOString(),
        decisions: 1, actions: 2, private: 'secret' };
      const channel = headlessLive(dir, 'Synthetic', run);
      running.add(channel);
      channel.observe(png(slot.slice(1)));
      channel.submit([{ type: 'key', key: 'secret' }, { type: 'click', x: Number(slot), y: 7 }], 0);
      sessions.push({ dir, run, channel, url: base + 'live/' + run.id + '/' });
    }
    const [first, second] = sessions;
    assert.equal((await fetch(first.url + 'frame', options)).status, 404);
    for (let i = 0; i < 50 && (await recordings(store)).size < 2; i++) await delay(10);
    const rows = await catalog();
    assert.equal(rows.length, 2);
    assert.ok(rows.every(r => r.live && r.headless && !r.playable && r.game === 'beneath-a-steel-sky'));
    assert.doesNotMatch(JSON.stringify(rows), /secret|directory|private/);
    const data = await (await fetch(base + 'results')).json();
    assert.deepEqual(data.games, []);
    assert.equal((await fetch(base + 'replays/' + first.run.id + '.scummreplay', options)).status, 404);
    assert.equal((await fetch(first.url + 'frame')).status, 403);
    for (const { run, url, channel } of sessions) {
      const frame = await fetch(url + 'frame', options);
      assert.equal(frame.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await frame.arrayBuffer()), png(run.directory.slice(1)));
      const actions = await (await fetch(url + 'actions', options)).json();
      assert.equal(actions[1].x, Number(run.directory));
      assert.equal(actions[0].state, 'submitted');
      assert.doesNotMatch(JSON.stringify(actions), /secret/);
      channel.observe(png('ff'));
      assert.equal((await (await fetch(url + 'actions', options)).json())[0].state, 'done');
      assert.equal((await fetch(url + 'control', options)).status, 404);
      assert.equal((await fetch(url + 'frame', { ...options, method: 'POST' })).status, 405);
    }
    first.channel.observe(Buffer.from('not a PNG'));
    assert.equal((await fetch(first.url + 'frame', options)).status, 404);
    const preview = first.channel.submit([{ type: 'wait', ms: 500 }, { type: 'wait', ms: 500 }], 2, 4);
    preview(png('10'));
    preview(png('20'));
    first.channel.observe(png('ff'));
    const batch = await (await fetch(first.url + 'actions', options)).json();
    assert.deepEqual(batch.slice(-2).map(row => [row.turn, row.stepMs]), [[4, 0], [4, 125]]);
    for (const row of batch.slice(-2)) assert.equal(row.received - Date.parse(row.timestamp), 250);
    const burst = first.channel.submit([{ type: 'wait', ms: 100 }, { type: 'click', x: 1, y: 1 },
      { type: 'wait', ms: 10000 }], 4, 5);
    burst(png('30'));
    first.channel.observe(png('ff'), ['executed', 'failed', 'skipped']);
    const partial = await (await fetch(first.url + 'actions', options)).json();
    assert.deepEqual(partial.slice(-3).map(row => [row.n, row.stepMs, row.state]),
      [[5, 0, 'done'], [6, 125, 'failed'], [7, 125, 'skipped']]);
    assert.deepEqual(await readdir(first.dir), ['headless.json']);
    for (const file of ['recording.json', 'trajectory.jsonl']) await writeFile(path.join(first.dir, file), '{}');
    await first.channel.stop();
    running.delete(first.channel);
    assert.equal((await fetch(first.url + 'frame', options)).status, 404);
    const final = (await catalog()).find(row => row.id === first.run.id);
    assert.ok(final.playable && !final.live);
    assert.equal((await fetch(second.url + 'frame', options)).status, 200);
  });

test('an abandoned heartbeat disappears and never turns into a playable run', async t => {
  const store = await mkdtemp(path.join(tmpdir(), 'bench-stale-live-'));
  t.after(() => rm(store, { recursive: true, force: true }));
  const file = path.join(store, 'headless.json');
  const run = { id: randomUUID(), game: 'sky', directory: '001', started: new Date().toISOString() };
  await writeFile(file, JSON.stringify({ schema_version: 1, mode: 'headless-development', live: true, run }));
  assert.equal((await recordings(store)).size, 1);
  await utimes(file, 1, 1);
  assert.equal((await recordings(store)).size, 0);
});

test('live and finished runs expose only the first crossings from a matching story map', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bench-story-'));
  const run = { id: randomUUID(), game: 'sky', started: new Date().toISOString(), directory: '001' };
  const channel = headlessLive(directory, 'MCP', run);
  t.after(async () => { await channel.stop(); await rm(directory, { recursive: true, force: true }); });
  const entry = async () => (await recordings(directory)).get(run.id);
  for (let i = 0; i < 50 && !await entry(); i++) await delay(10);
  const story = { game: 'beneath-a-steel-sky', revision: 'c'.repeat(64),
    points: [{ tick: 2, progress: 0 }, { tick: 11, progress: 50, label: 'private' }] };
  channel.progress(story);
  for (let i = 0; i < 100 && !(await entry())?.points; i++) await delay(25);
  const live = await entry();
  assert.equal(live.live, true);
  assert.deepEqual(live.points, [{ tick: 2, progress: 0 }, { tick: 11, progress: 50 }]);
  run.game_ms = 1000;
  channel.indexTimes({ checks: Array.from({ length: 11 }, (_, i) => [i + 1, 200 + i * 100]) });
  await channel.stop();
  assert.deepEqual((await entry()).points, live.points);
  assert.deepEqual((await entry()).times, [100, 1000]);
  for (const storyTimes of [[1], [1, 'private'], [100, 99], [0, 1001]]) {
    const meta = { schema_version: 1, mode: 'headless-development', live: false, run: { ...run, storyTimes } };
    await writeFile(path.join(directory, 'headless.json'), JSON.stringify(meta));
    assert.equal((await entry()).times, undefined);
  }
  for (const changed of [{ game: 'other' }, { revision: 'invalid' }, { points: [...story.points, { tick: 9, progress: 100 }] },
    { points: [{ tick: 1, progress: 101 }] }]) {
    const meta = { schema_version: 1, mode: 'headless-development', live: false, run: { ...run, story: { ...story, ...changed } } };
    await writeFile(path.join(directory, 'headless.json'), JSON.stringify(meta));
    assert.equal((await entry()).points, undefined);
  }
});
