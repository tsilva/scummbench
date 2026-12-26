import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startDashboard } from '../src/dashboard.js';
import { root } from '../src/contracts.js';

const game = 'beneath-a-steel-sky', old = 'a'.repeat(64), revision = 'b'.repeat(64);
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bench-regrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const backend = path.join(dir, 'engine'), runs = path.join(dir, 'runs'), games = path.join(dir, 'games');
  for (const folder of ['engine/scripts', 'engine/agent-backbone/src', 'games/sky', 'runs'])
    await mkdir(path.join(dir, folder), { recursive: true });
  const put = (name, value) => writeFile(path.join(backend, name), value);
  await put('package.json', '{"name":"scummweb","type":"module"}');
  await put('revision', revision);
  await put('scripts/generate-game-progress.mjs', `
    import { readFile } from 'node:fs/promises';
    export async function loadGameProgress(game) {
      return { map: { game }, revision: await readFile(new URL('../revision', import.meta.url), 'utf8') };
    }`);
  await put('agent-backbone/src/headless.js', `
    import { appendFile, readFile } from 'node:fs/promises';
    export function createHeadlessPool() {
      return { async verify(recording, frames, signal, video) {
        await appendFile(new URL('../../checks', import.meta.url), 'x');
        if (recording.fail || video || frames.length !== 2 || frames[1].tick !== 3) throw Error('Replay mismatch');
        return { game: '${game}', revision: recording.wrong ? '${old}' :
          await readFile(new URL('../../revision', import.meta.url), 'utf8'),
          points: [{ tick: 1, progress: 0 }, { tick: recording.late ? 4 : 2, progress: 75, raw: 'secret' }] };
      } };
    }`);
  async function add(name, map = old, changes = {}, live = false) {
    const id = randomUUID(), folder = path.join(runs, name);
    await mkdir(folder);
    const run = { id, game: 'sky', directory: '001', actions: 1, game_ms: 500, started: new Date().toISOString() };
    if (map) run.story = { game, revision: map, points: [{ tick: 1, progress: 25 }] };
    await writeFile(path.join(folder, 'headless.json'), JSON.stringify({ mode: 'headless-development', schema_version: 1, run, live }));
    const trace = { source: 'headless-v1', target: 'sky', tick: 3, elapsed: 500, checks: [[1, 100], [2, 200], [3, 600]], ...changes };
    await writeFile(path.join(folder, 'recording.json'), JSON.stringify(trace));
    const frame = tick => ({ type: 'observation', tick, image: { sha256: 'e'.repeat(64) } });
    await writeFile(path.join(folder, 'trajectory.jsonl'), [frame(1),
      { type: 'decision', decision: { type: 'act', actions: [{ type: 'wait', ms: 500 }] } }, frame(3)].map(row => JSON.stringify(row)).join('\n'));
    return { id, folder };
  }
  const env = { ...process.env, SCUMMWEB_DIR: backend, SCUMMBENCH_HEADLESS_GAMES: games };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [path.join(root, 'src/cli.js'), 'regrade', '--runs', runs, ...args],
    { env, stdio: ['ignore', 'pipe', 'pipe'] }));
  const original = process.env.SCUMMWEB_DIR;
  process.env.SCUMMWEB_DIR = backend;
  t.after(() => { if (original === undefined) delete process.env.SCUMMWEB_DIR; else process.env.SCUMMWEB_DIR = original; });
  const server = startDashboard({ runsDirectory: runs, registryDirectory: path.join(dir, 'registry') });
  t.after(() => server.close());
  await once(server, 'listening');
  async function catalog() {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/replays', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
    const text = await response.text();
    assert.doesNotMatch(text, /secret|fingerprint|mapRevision|currentRevision|directory/);
    return JSON.parse(text);
  }
  return { add, cli, backend, catalog, put };
}

test('map updates trigger explicit headless recomputation with original ticks and immutable evidence', async t => {
  const { add, cli, backend, catalog, put } = await fixture(t);
  const { id, folder } = await add('stale');
  const originals = async () => Promise.all(['headless.json', 'recording.json', 'trajectory.jsonl'].map(name => readFile(path.join(folder, name))));
  const before = await originals();
  await add('same', revision);
  await add('missing', null);
  assert.equal(cli().needed, 2);
  assert.equal((await catalog()).find(row => row.id === id).progressState, 'outdated');
  await assert.rejects(readFile(path.join(backend, 'checks')), { code: 'ENOENT' });
  assert.equal(cli('--run', id, '--apply').recomputed, 1);
  const entry = (await catalog()).find(row => row.id === id);
  assert.equal(entry.progressState, 'recomputed');
  assert.deepEqual(entry.times, [0, 100]);
  assert.deepEqual(entry.points, [{ tick: 1, progress: 0 }, { tick: 2, progress: 75 }]);
  assert.equal(cli('--game', game, '--apply').recomputed, 1);
  assert.equal(cli('--apply').needed, 0);
  assert.equal(await readFile(path.join(backend, 'checks'), 'utf8'), 'xx');
  assert.deepEqual(await originals(), before);
  await put('revision', old);
  const original = (await catalog()).find(row => row.id === id);
  assert.equal(original.progressState, 'current');
  assert.equal(original.points[0].progress, 25);
  await put('revision', revision);
  await writeFile(path.join(folder, 'trajectory.jsonl'), '\n', { flag: 'a' });
  assert.equal((await catalog()).find(row => row.id === id).progressState, 'outdated');
  await put('revision', 'bad');
  assert.ok((await catalog()).every(row => row.progressState === 'unknown'));
});

test('divergent, incompatible, incomplete and live attempts never receive a new reading', async t => {
  const { add, cli, catalog } = await fixture(t);
  const bad = await Promise.all(['fail', 'late', 'wrong'].map(name => add(name, old, { [name]: true })));
  const live = await add('live', old, {}, true);
  const legacy = await add('legacy', old, { source: undefined });
  const broken = await add('broken');
  await rm(path.join(broken.folder, 'recording.json'));
  let result;
  assert.throws(() => cli('--apply'), error => {
    result = JSON.parse(error.stdout);
    return error.status === 1;
  });
  assert.equal(result.failed, 3);
  assert.equal(result.recomputed, 0);
  const rows = await catalog();
  assert.equal(rows.find(row => row.id === live.id).progressState, 'pending');
  for (const { id } of [legacy, broken]) assert.equal(rows.find(row => row.id === id).progressState, 'blocked');
  for (const { id, folder } of bad) {
    assert.equal(rows.find(row => row.id === id).points[0].progress, 25);
    assert.ok(!(await readdir(folder)).some(name => name.startsWith('.progress-')));
  }
});
