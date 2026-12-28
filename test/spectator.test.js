import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startDashboard } from '../src/dashboard.js';
import { liveRun } from '../src/live-run.js';
import { actionFeed } from '../src/spectator.js';
import { gameTask } from '../src/full-game.js';

const now = () => new Date().toISOString();
test('action feed isolates overlapping batches, redacts inputs and bounds history', () => {
  const feed = actionFeed();
  const first = {}, second = {};
  feed.submit([{ type: 'click', x: 4, y: 7 }, { type: 'key', key: 'secret' }], 0, now(), first);
  feed.submit([{ type: 'secret' }], 2, now(), second);
  feed.finish({ type: 'mcp_error' }, second);
  feed.finish({ type: 'mcp', params: { name: 'act' }, result: { isError: true, content: [
    { type: 'text', text: JSON.stringify({ steps: [{}, { state: 'failed' }], error: 'secret' }) }] } }, first);
  assert.deepEqual(feed.recent.map(row => row.state), ['done', 'failed', 'unknown']);
  assert.doesNotMatch(JSON.stringify(feed.recent), /secret/);
  for (let i = 3; i < 104; i++) feed.submit([{ type: 'wait', ms: i }], i, now(), {});
  assert.equal(feed.recent.length, 80);
  assert.equal(feed.recent.at(-1).n, 104);
});

test('the live history limit keeps the oldest visible turn intact', () => {
  const feed = actionFeed();
  for (let i = 0; i < 3; i++) feed.submit(Array(30).fill({ type: 'click' }), 30 * i, now(), {});
  assert.equal(feed.recent.length, 60);
  assert.equal(feed.recent[0].n, 31);
});

test('same-time submissions remain separate and only matching capture times enter the feed', () => {
  const feed = actionFeed();
  const at = new Date(5000).toISOString();
  const first = {}, second = {};
  feed.submit([{ type: 'move' }, { type: 'wait', ms: 400 }], 0, at, first, 3, 'private-first');
  feed.submit([{ type: 'click' }], 2, at, second, 4, 'private-second');
  feed.sample('private-first', 1, new Date(4950).toISOString());
  feed.sample('private-second', 0, new Date(5040).toISOString());
  feed.sample('private-first', 1, new Date(5125).toISOString());
  feed.sample('private-first', 1, new Date(5250).toISOString());
  assert.deepEqual(feed.recent.map(row => [row.turn, row.stepMs]), [[3, undefined], [3, 125], [4, 40]]);
  assert.doesNotMatch(JSON.stringify(feed.recent), /private/);
});

test('loopback dashboard isolates concurrent live images and actions, then drops closed feeds', async t => {
  const runsDirectory = await mkdtemp(path.join(tmpdir(), 'bench-watch-'));
  const server = startDashboard({ runsDirectory, registryDirectory: path.join(runsDirectory, 'empty') });
  const trackers = [], game = 'queen', prefix = '/' + 'c'.repeat(48) + '/';
  let wrongSession = false, stale = false, malformed = false;
  const viewer = createServer((req, res) => {
    const sessionId = req.url.split('/')[1][0];
    if (req.url.endsWith('/status')) {
      const frame = { sessionId: wrongSession ? 'other' : sessionId, phase: 'ready', game,
        timestamp: stale ? new Date(0).toISOString() : now(), id: 'abc' };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        phase: 'ready', game, sessionId, frame, secret: 'private' }));
    } else if (req.url.endsWith('/frame/abc')) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(malformed ? 'private'
        : Buffer.from([255, 216, sessionId.charCodeAt(0), 255, 217]));
    } else res.writeHead(404).end();
  });
  t.after(async () => {
    await Promise.all(trackers.map(live => live.stop()));
    server.close(); viewer.close();
    await rm(runsDirectory, { recursive: true, force: true });
  });
  await once(server, 'listening');
  viewer.listen(0, '127.0.0.1');
  await once(viewer, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api/';
  const source = 'http://127.0.0.1:' + viewer.address().port;
  const urls = [];
  for (const session of ['c', 'd']) {
    const id = randomUUID(), dir = path.join(runsDirectory, id);
    await mkdir(dir);
    await writeFile(path.join(dir, 'backend-provenance.json'), '{}');
    const samples = [];
    const live = liveRun(dir, { run_id: id, game, started_at: now(), label: 'Player ' + session,
      kind: 'full-game', task_sha256: gameTask(game).sha256 }, () => ({ samples, session }));
    trackers.push(live);
    const url = base + 'live/' + id + '/';
    urls.push(url);
    await live.refresh();
    live.setViewer({ viewerUrl: source + prefix.replaceAll('c', session), sessionId: session, game }, session);
    live.record({ type: 'action_submission', actions: [{ type: 'wait', ms: session.charCodeAt(0) }], timestamp: now() });
    live.record({ type: 'action_receipt', content: [{ type: 'text', text: '{"steps":[{}]}' }] });
    live.record({ type: 'decision', timestamp: now(), cumulative_usd: 0.05 });
    samples.push({ timestamp: now(), progress: { state: 'tracked', game, percent: 5, completed: 1,
      total: 20, won: false, map_revision: 'c'.repeat(64) } });
    await live.refresh();
    assert.equal((await fetch(url + 'frame')).status, 404);
  }
  const data = await (await fetch(base + 'results')).json();
  const runs = data.games.flatMap(g => g.benchmarks.flatMap(v => v.runs));
  assert.equal(runs.length, 2, JSON.stringify(data.diagnostics));
  assert.equal(runs[0].points.at(-1).progress, 5);
  assert.equal(runs[0].api_equivalent_usd, 0.05);
  for (const [index, url] of urls.entries()) {
    const response = await fetch(url + 'frame');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(response.headers.get('content-type'), 'image/jpeg');
    assert.equal(new Uint8Array(await response.arrayBuffer())[2], 99 + index);
    const actions = await (await fetch(url + 'actions')).json();
    assert.equal(actions[0].ms, 99 + index);
    assert.equal(actions[0].state, 'done');
    assert.equal((await fetch(url + 'frame', { headers: { Origin: 'https://other.invalid' } })).status, 403);
    assert.equal((await fetch(url + 'frame', { method: 'POST' })).status, 405);
    assert.equal((await fetch(url + 'status')).status, 404);
  }
  wrongSession = true;
  assert.equal((await fetch(urls[0] + 'frame')).status, 404);
  wrongSession = false; stale = true;
  assert.equal((await fetch(urls[0] + 'frame')).status, 404);
  stale = false; malformed = true;
  assert.equal((await fetch(urls[0] + 'frame')).status, 404);
  malformed = false;
  await trackers.shift().stop();
  assert.equal((await fetch(urls[0] + 'actions')).status, 404);
  assert.equal((await fetch(urls[1] + 'frame')).status, 200);
});

test('mouse variants are sanitized before the live feed and recording', () => {
  let recorded;
  const feed = actionFeed({ submit: rows => { recorded = rows; } });
  feed.submit([{ type: 'click', mode: 'menu' }, { type: 'click', mode: 'right' },
    { type: 'click', button: 'middle' }, { type: 'click', count: 2 },
    { type: 'click', hold_ms: 500 }, { type: 'click', mode: 'private' },
    { type: 'keyboard', text: 'private', mode: 'menu' }], 0, now(), {});
  assert.deepEqual(feed.recent.map(r => r.variant), ['menu', 'right', 'middle', 'double', 'long', undefined, undefined]);
  assert.deepEqual(recorded, feed.recent);
  assert.doesNotMatch(JSON.stringify(recorded), /private|hold_ms|count|mode/);
});

test('drag buttons and compound clicks retain only allowlisted details', () => {
  let recorded;
  const feed = actionFeed({ submit: rows => { recorded = rows; } }, 'right');
  feed.submit([...[undefined, 'right', 'middle', 'private'].map(button => ({ type: 'drag', button })),
    { type: 'click', count: 2, button: 'right' }, { type: 'click', hold_ms: 600, button: 'middle' },
    { type: 'click', mode: 'menu', button: 'left' }], 0, now(), {});
  assert.deepEqual(recorded.map(r => [r.button, r.variant]), [
    ['left', undefined], ['right', undefined], ['middle', undefined], [undefined, undefined],
    ['right', 'double'], ['middle', 'long'], ['right', 'menu']
  ]);
  assert.doesNotMatch(JSON.stringify(recorded), /private|hold_ms|count|mode/);
});
