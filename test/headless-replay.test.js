import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { digest } from '../src/contracts.js';
import { startDashboard } from '../src/dashboard.js';
import { recordings } from '../src/replay-download.js';
import { discover } from '../src/results-feed.js';
import { headlessTimeline } from '../src/headless-replay.js';
import { validateReplay } from '../web/replay-model.js';
import { recentlyPlayed } from '../web/library-query.js';
import { games } from '../web/catalog.js';
import targets from '../src/headless-targets.json' with { type: 'json' };

const game = 'beneath-a-steel-sky';
const trace = { target: 'sky', tick: 2, checks: [[1, 100], [2, 600]], elapsed: 500 };
const events = sha256 => [
  { type: 'observation', tick: 1, image: { sha256, path: '../../secret' } },
  { type: 'decision', decision: { type: 'observe' } },
  { type: 'decision', decision: { type: 'act', actions: [{ type: 'key', key: 'secret' }, { type: 'wait', ms: 100 }] } },
  { type: 'step' },
  { type: 'observation', tick: 2, image: { sha256 } },
  { type: 'decision', decision: { type: 'finish' } }
];

async function sample(t) {
  const store = await mkdtemp(path.join(tmpdir(), 'bench-headless-replay-'));
  t.after(() => rm(store, { recursive: true, force: true }));
  const dir = path.join(store, '001');
  const save = (file, value) => writeFile(path.join(store, file), JSON.stringify(value));
  await mkdir(dir);
  const run = { directory: '001', game: 'sky', actions: 2, decisions: 3, game_ms: 500, start_ms: 0 };
  const meta = { mode: 'headless-development', agent: 'Synthetic Player', schema_version: 1, wall_ms: 900,
    provenance: { private: 'secret' }, runs: [run] };
  await save('summary.json', meta);
  await save('001/recording.json', trace);
  await writeFile(path.join(dir, 'trajectory.jsonl'), events(digest('test')).map(row => JSON.stringify(row)).join('\n'));
  return { store, dir, run, meta, save };
}

test('discovery handles legacy slots and stopped games without registering scores or accepting paths', async t => {
  const { dir, store, meta, run, save } = await sample(t);
  await mkdir(path.join(store, '002'));
  await symlink(dir, path.join(store, '003'), 'dir');
  meta.runs.push({ ...run, directory: '002', failure: 'startup' }, { ...run, directory: '003' },
    { ...run, directory: '../' }, { ...run, game: '../../secret' });
  await save('summary.json', meta);
  const library = await recordings(store);
  assert.equal(library.size, 2);
  const [first, second] = library.values();
  assert.equal(first.game, game);
  assert.ok(first.playable && !second.playable && second.failed);
  assert.deepEqual([...library.keys()], [...(await recordings(store)).keys()]);
  assert.deepEqual(await discover(store, false), []);
  assert.deepEqual(await discover(store, true), []);
  assert.equal(Object.values(targets).every(id => games.some(g => g.id === id)), true);
  assert.equal(targets['monkey-demo'], 'the-secret-of-monkey-island-demo');
  const recent = recentlyPlayed([{ id: game, benchmarks: [{ runs: [{ date: '2000-01-01', points: [{ progress: 10 }] }] }] }],
    [first, second, { game, started: first.started }]);
  assert.equal(recent[0].count, 3);
  assert.equal(recent[0].progress, undefined);
});

test('headless timelines use virtual time and reject invalid clocks and unpaired batches', () => {
  const entry = { target: 'sky', actions: 2 };
  const rows = events(digest('test'));
  const timeline = headlessTimeline(entry, trace, rows);
  assert.equal(timeline.duration, 625);
  assert.deepEqual(timeline.actions[0], { type: 'key', n: 1, turn: 2, at: 0, stepMs: 0, received: 500, state: 'replayed' });
  assert.equal(timeline.actions[1].stepMs, 130);
  assert.doesNotMatch(JSON.stringify(timeline), /secret/);
  assert.throws(() => headlessTimeline(entry, trace, rows.slice(0, 3)));
  assert.throws(() => headlessTimeline(entry, { ...trace, elapsed: -1 }, rows));
  assert.throws(() => headlessTimeline(entry, { ...trace, target: 'queen' }, rows));
  assert.throws(() => headlessTimeline(entry, trace, events('../../secret')));
});

test('reconstructed video adds opening warmup exactly once to dispatch times', () => {
  const rows = events(digest('test'));
  rows[0].pointer = [];
  rows[0].tick = 2;
  rows[4].tick = 3;
  const point = { at: 75, x: 20, y: 40, buttons: 2 };
  rows.splice(4, 0, { type: 'checkpoint', pointer: [{ ...point, private: 'secret' }] });
  const clock = { ...trace, tick: 3, checks: [[1, 100], [2, 300], [3, 600]] };
  assert.deepEqual(headlessTimeline({ target: 'sky' }, clock, rows).pointer, [{ ...point, at: 275 }]);
});

test('headless replay preserves drag and double-click buttons', () => {
  const rows = events(digest('test'));
  rows[2].decision.actions = [
    { type: 'drag', from_x: 4, from_y: 10, x: 20, y: 80, button: 'right' },
    { type: 'click', x: 20, y: 80, button: 'middle', count: 2 },
  ];
  const { actions } = headlessTimeline({ target: 'sky', actions: 2 }, trace, rows);
  assert.deepEqual(actions.map(a => [a.button, a.variant]), [['right', undefined], ['middle', 'double']]);
});

test('headless action offsets follow input holds and waits without changing the submission clock', () => {
  const rows = events(digest('test'));
  rows[2].decision.actions = [
    { type: 'move', x: 13, y: 27 }, { type: 'wait', ms: 100 },
    { type: 'click', x: 13, y: 27, count: 2, hold_ms: 30 }, { type: 'wait', ms: 50 }
  ];
  const { actions } = headlessTimeline({ target: 'sky', actions: 4 }, trace, rows);
  assert.deepEqual(actions.map(a => a.stepMs), [0, 16, 116, 292]);
  assert.equal(actions[2].variant, 'double');
  assert.ok(actions.every(a => a.turn === 2 && a.at === 0 && a.received === 500));
  assert.ok(actions.every(a => !('hold_ms' in a) && !('count' in a)));
});

const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264');
test('same-origin playback is lazy, coalesces renders, strips private data and invalidates on change',
  { skip: !ffmpeg && 'FFmpeg with libx264 unavailable' }, async t => {
    const { store, dir, save } = await sample(t);
    const png = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-']);
    const sha = digest(png);
    await mkdir(path.join(dir, 'screenshots'));
    await writeFile(path.join(dir, 'screenshots', sha + '.png'), png);
    const trajectory = path.join(dir, 'trajectory.jsonl');
    await writeFile(trajectory, events(sha).map(e => JSON.stringify(e)).join('\n'));
    const checkout = path.join(store, 'synthetic');
    const backbone = path.join(checkout, 'agent-backbone/src');
    await mkdir(backbone, { recursive: true });
    await mkdir(path.join(checkout, '.local/replay/games/sky'), { recursive: true });
    await save('synthetic/package.json', { name: 'scummweb', type: 'module' });
    await writeFile(path.join(backbone, 'server.js'), '');
    const log = path.join(checkout, 'renders');
    await writeFile(path.join(backbone, 'headless.js'), `
      import { appendFileSync } from 'node:fs';
      export function createHeadlessPool() {
        return { async verify(recording, frames, signal, video) {
          appendFileSync(${JSON.stringify(log)}, 'x');
          for (let i = 0; i < 5; i++) await video.write(Buffer.from('${png.toString('base64')}', 'base64'));
        } };
      }`);
    const original = { SCUMMWEB_DIR: process.env.SCUMMWEB_DIR,
      SCUMMBENCH_HEADLESS_GAMES: process.env.SCUMMBENCH_HEADLESS_GAMES };
    process.env.SCUMMWEB_DIR = checkout;
    process.env.SCUMMBENCH_HEADLESS_GAMES = path.join(checkout, '.local/replay/games');
    t.after(() => {
      for (const key of ['SCUMMWEB_DIR', 'SCUMMBENCH_HEADLESS_GAMES']) {
        if (original[key] == null) delete process.env[key];
        else process.env[key] = original[key];
      }
    });
    const dashboard = startDashboard({ runsDirectory: store, registryDirectory: path.join(store, 'registry') });
    t.after(() => dashboard.close());
    await once(dashboard, 'listening');
    const base = 'http://127.0.0.1:' + dashboard.address().port + '/api/replays';
    const options = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
    const catalog = await (await fetch(base, options)).text();
    assert.doesNotMatch(catalog, /secret|directory|recording.json|target|screenshots/);
    const [{ id }] = JSON.parse(catalog);
    const url = base + '/' + id + '.scummreplay';
    assert.equal((await fetch(url)).status, 403);
    await assert.rejects(readFile(log), { code: 'ENOENT' });
    const get = async mode => {
      const response = await fetch(url, options);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-replay-source'), mode);
      const data = Buffer.from(await response.arrayBuffer());
      const offset = 44 + data.readUInt32BE(8);
      const index = validateReplay(JSON.parse(data.subarray(44, offset)));
      assert.equal(index.id, id);
      assert.equal(index.video, digest(data.subarray(offset)));
      assert.equal(index.actions.length, 2);
      assert.doesNotMatch(JSON.stringify(index), /secret/);
      return digest(data);
    };
    const [a, b] = await Promise.all([get('engine'), get('engine')]);
    assert.equal(a, b);
    assert.equal(await get('engine'), a);
    assert.equal(await readFile(log, 'utf8'), 'x');
    await rename(backbone, path.join(checkout, 'disabled'));
    await save('001/recording.json', { ...trace, digest: 'changed' });
    await get('observations');
    await writeFile(trajectory, 'invalid');
    assert.equal((await fetch(url, options)).status, 409);
    assert.ok(!(await readdir(dir)).some(name => name.startsWith('.render-')));
  });

test('headless milestone times follow native ticks inside a batch with no invented cost', () => {
  const entry = { target: 'sky', actions: 2, points: [{ tick: 1, progress: 0 }, { tick: 2, progress: 50 }] };
  const rows = events(digest('test'));
  rows.find(row => row.tick === 2).tick = 3;
  const recording = { ...trace, tick: 3, checks: [[1, 100], [2, 275], [3, 600]] };
  assert.deepEqual(headlessTimeline(entry, recording, rows).points, [
    { at: 0, progress: 0, actions: 0, cost: null }, { at: 175, progress: 50, actions: 2, cost: null }
  ]);
  assert.throws(() => headlessTimeline({ ...entry, points: [{ tick: 4, progress: 100 }] }, recording, rows));
});
