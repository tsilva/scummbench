import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { digest, root } from '../src/contracts.js';
import { recordings } from '../src/replay-download.js';
import { runHeadless } from '../src/headless.js';

async function setup(t, mode = 'click') {
  const temp = await mkdtemp(path.join(tmpdir(), 'scummbench-headless-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const counts = { compiled: 0, active: 0, peak: 0, steps: 0, closed: 0, verified: 0 };
  const cancel = new AbortController();
  const options = {
    games: ['one', 'two', 'three'], turns: 2, jobs: 2, warmup: 100, responseMs: 3000,
    output: path.join(temp, 'batch'), signal: cancel.signal,
    agent: { command: process.execPath, args: [path.join(root, 'test/fixtures/agent.js'), mode], label: 'fixture' },
    async createPool() {
      counts.compiled++;
      return {
        async start(game, warmup) {
          assert.equal(warmup, 100);
          counts.peak = Math.max(counts.peak, ++counts.active);
          let tick = 0;
          const frame = () => ({ tick: ++tick, width: 3, height: 2, captureMs: 0,
            png: Buffer.from(game + tick), evaluator: { room_id: 123 } });
          return {
            first: frame(),
            async act(actions) {
              assert.deepEqual(actions, [{ type: 'click', x: 1, y: 1 }]);
              counts.steps++;
              return frame();
            },
            async finish() { return { game, elapsed: tick, input: { events: [1] } }; },
            async close() { counts.active--; counts.closed++; }
          };
        },
        async verify({ game, elapsed }, frames) {
          if (game === 'two') throw Error('Mismatch');
          assert.equal(frames.length, elapsed);
          for (const { tick, sha256 } of frames) assert.equal(sha256, digest(game + tick));
          counts.verified++;
        }
      };
    }
  };
  return { options, counts, cancel };
}

test('one compilation, bounded independent players, private screenshots and isolated replay failures', async t => {
  const { options, counts } = await setup(t);
  const summary = await runHeadless({ ...options, replayJobs: 1 });
  assert.deepEqual(counts, { compiled: 1, active: 0, peak: 2, steps: 6, closed: 3, verified: 2 });
  assert.equal(summary.official_eligible, false);
  assert.equal(summary.verified, 2);
  assert.ok(summary.steady_agent_fraction > 0 && summary.steady_agent_fraction < 1);
  assert.equal(summary.runs[1].failure, 'replay');
  assert.equal(summary.runs[2].decisions, 2);
  const rows = (await readFile(path.join(options.output, '001', 'trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.at(-1).tick, 3);
  assert.equal(rows[0].image.sha256, digest('one1'));
  await assert.rejects(readFile(path.join(options.output, '001', 'run.json')), { code: 'ENOENT' });
  await assert.rejects(runHeadless(options), { code: 'EEXIST' });
});

test('default and explicit zero archive successful gameplay without invoking a verifier', async t => {
  for (const flags of [{}, { replayJobs: 0 }]) {
    const { options, counts } = await setup(t);
    const summary = await runHeadless({ ...options, ...flags });
    assert.equal(summary.completed, 3);
    const library = await recordings(options.output);
    assert.deepEqual([...library.keys()], summary.runs.map(run => run.id));
    assert.equal(library.get(summary.runs[0].id).actions, 2);
    assert.equal(summary.verified, 0);
    assert.equal(counts.verified, 0);
    assert.equal(summary.replay_jobs, 0);
    assert.equal(summary.peak_replays, 0);
    assert.equal(summary.peak_queued, 0);
    assert.equal(summary.drain_ms, 0);
    assert.equal(summary.wall_ms, summary.gameplay_ms);
    assert.ok(summary.steady_agent_fraction > 0);
    assert.ok(summary.runs.every(r => !r.verified && !r.failure && !('replay_ms' in r)));
    const recording = await readFile(path.join(options.output, '002', 'recording.json'), 'utf8');
    assert.equal(JSON.parse(recording).game, 'two');
  }
});

test('unsupported inputs and unresponsive players never drive the game', async t => {
  for (const mode of ['load', 'timeout', 'malformed']) {
    const { options, counts } = await setup(t, mode);
    const result = await runHeadless({ ...options, games: ['one'], responseMs: mode === 'timeout' ? 100 : 3000 });
    assert.equal(result.runs[0].failure, mode === 'timeout' ? 'agent_timeout' : 'player');
    assert.equal(counts.steps, 0);
    assert.equal(counts.closed, 1);
    assert.equal(result.verified, 0);
    assert.equal(result.completed, 0);
  }
});

test('observe reuses the frozen surface and abort stops queued games', async t => {
  const { options, counts, cancel } = await setup(t, 'observe');
  const summary = await runHeadless({ ...options, games: ['one'] });
  assert.equal(counts.steps, 0);
  assert.equal(summary.runs[0].images, 1);
  assert.equal(summary.runs[0].decisions, 2);
  const createPool = async () => {
    const pool = await options.createPool();
    return { ...pool, async start(...args) {
      setImmediate(() => cancel.abort());
      return pool.start(...args);
    } };
  };
  const pending = runHeadless({ ...options, createPool, output: options.output + '-cancel', jobs: 1,
    agent: { ...options.agent, args: [options.agent.args[0], 'timeout'] } });
  const result = await pending;
  assert.equal(result.runs.length, 1);
  assert.equal(result.runs[0].failure, 'cancelled');
  assert.equal(counts.active, 0);
});

test('gameplay continues while a replay is blocked and the batch waits for the queue', { timeout: 10000 }, async t => {
  const { options, counts } = await setup(t);
  const pool = await options.createPool();
  const firstReplay = Promise.withResolvers();
  const lastGame = Promise.withResolvers();
  const release = Promise.withResolvers();
  const order = [];
  let finished = false;
  const batch = runHeadless({ ...options, jobs: 1, turns: 1, replayJobs: 1, createPool: async () => ({
    ...pool,
    async start(game, ...args) {
      if (game === 'three') lastGame.resolve();
      return pool.start(game, ...args);
    },
    async verify(recording, ...args) {
      order.push(recording.game);
      firstReplay.resolve();
      await release.promise;
      return pool.verify(recording, ...args);
    }
  }) }).then(summary => { finished = true; return summary; });
  try {
    await Promise.all([firstReplay.promise, lastGame.promise]);
    assert.deepEqual(order, ['one']);
    assert.equal(counts.closed, 2);
    assert.equal(finished, false);
    const listed = [...(await recordings(options.output)).values()];
    assert.deepEqual(listed.slice(0, 2).map(row => row.game), ['one', 'two']);
    await writeFile(path.join(options.output, '002', 'recording.json'), '{"game":"replacement"}');
  } finally { release.resolve(); }
  const summary = await batch;
  assert.deepEqual(order, ['one', 'three']);
  assert.equal(summary.peak_replays, 1);
  assert.ok(summary.peak_queued >= 1);
  assert.equal(summary.verified, 2);
  assert.equal(summary.runs[1].failure, 'replay');
  assert.ok(summary.runs[2].start_ms < summary.runs[0].start_ms + summary.runs[0].wall_ms);
  assert.ok(summary.drain_ms >= 0);
});

test('two verifier slots run concurrently and cancellation skips queued replays', { timeout: 10000 }, async t => {
  const { options, cancel } = await setup(t);
  const pool = await options.createPool();
  const both = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const batch = runHeadless({ ...options, turns: 1, jobs: 1, replayJobs: 2,
    games: ['one', 'two', 'three', 'four'], createPool: async () => ({
      ...pool,
      async start(game, ...args) {
        if (game === 'four') {
          await both.promise;
          cancel.abort();
          release.resolve();
        }
        return pool.start(game, ...args);
      },
      async verify({ game }) {
        calls.push(game);
        if (calls.length === 2) both.resolve();
        await release.promise;
      }
    }) });
  const result = await batch;
  assert.deepEqual(calls.sort(), ['one', 'two']);
  assert.equal(result.peak_replays, 2);
  assert.equal(result.peak_queued, 1);
  assert.equal(result.verified, 0);
  assert.ok(result.runs.every(run => run.failure === 'cancelled'));
});

test('reject invalid replay concurrency before creating output', async t => {
  const { options, counts } = await setup(t);
  for (const replayJobs of [-1, 1.5, 9]) {
    await assert.rejects(runHeadless({ ...options, replayJobs }), /replay concurrency/);
  }
  assert.equal(counts.compiled, 0);
});

test('headless CLI selects the baseline compiler and propagates verification failure', async t => {
  const { options } = await setup(t);
  const dir = path.dirname(options.output);
  const src = path.join(dir, 'agent-backbone/src');
  await mkdir(src, { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', name: 'scummweb' }));
  await writeFile(path.join(dir, 'player.json'), JSON.stringify(options.agent));
  await writeFile(path.join(src, 'server.js'), '');
  await writeFile(path.join(src, 'headless.js'), `
    export function createHeadlessPool() {
      if (!process.execArgv.includes('--liftoff-only')) throw Error('Missing compiler flag');
      return {
        start(game) {
          const first = { tick: 1, captureMs: 0, png: Buffer.from(game), width: 3, height: 2 };
          return { first, act: () => ({ ...first, tick: 2 }), close() {},
            finish: () => ({ game, elapsed: 2, input: { events: [1] } }) };
        },
        verify({ game }) { if (game === 'bad') throw Error('Replay mismatch'); }
      };
    }
  `);
  const result = spawnSync(process.execPath, [path.join(root, 'src/cli.js'), 'headless',
    '--scummweb', dir, '--games', dir, '--agent', path.join(dir, 'player.json'), '--game', 'bad',
    '--game', 'good', '--out', options.output, '--turns', '1', '--jobs', '1', '--replay-jobs', '2'],
  { encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 1, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.replay_jobs, 2);
  assert.equal(summary.verified, 1);
  assert.equal(summary.runs[0].failure, 'replay');
  assert.equal(summary.runs[1].verified, true);
  assert.equal(summary.completed, 1);
  const local = spawnSync(process.execPath, [path.join(root, 'src/cli.js'), 'headless',
    '--scummweb', dir, '--games', dir, '--agent', path.join(dir, 'player.json'), '--game', 'bad',
    '--out', options.output + '-local', '--turns', '1'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(local.status, 0, local.stderr);
  const receipt = JSON.parse(local.stdout);
  assert.equal(receipt.completed, 1);
  assert.equal(receipt.verified, 0);
  assert.equal(receipt.replay_jobs, 0);
});
