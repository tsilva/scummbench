import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readFile, writeFile, rename } from 'node:fs/promises';
import { root, json } from '../src/contracts.js';
import { ScummWebBackend } from '../src/backend.js';
import { runAttempt, verifyRun } from '../src/runner.js';
import { gameTask } from '../src/full-game.js';
import { createMeter } from '../src/meter.js';
import { aggregate } from '../src/aggregate.js';
import { fixedResult, createResultsFeed } from '../src/results-feed.js';

const prices = { date: '2026-01-01', usd_per_million: { fixture: { input: 2, cached_input: 0.5, output: 10 } } };
async function attempt(t, mode, agent = 'metered', game = 'flight-of-the-amazon-queen', snapshot = prices, createBackend) {
  const temp = await mkdtemp(path.join(tmpdir(), 'scummbench-game-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const backendConfig = { scummweb_dir: path.join(root, 'test/fixtures/backend'),
    scummweb_revision: 'a'.repeat(40), base_url: 'http://' + mode + '.invalid' };
  const agentConfig = { command: process.execPath, args: [path.join(root, 'test/fixtures/agent.js'), agent], label: 'Synthetic' };
  return runAttempt({ loadedTask: gameTask(game), backendConfig, prices: snapshot, agentConfig, createBackend,
    provenance: { commit_id: backendConfig.scummweb_revision, dirty: false }, output: path.join(temp, 'run') });
}

test('fresh full game ends on native win and verifies away from the original profile', async t => {
  const { directory, result } = await attempt(t, 'win');
  assert.equal(result.status, 'success');
  assert.equal(result.official_eligible, false);
  assert.deepEqual(result.progress.points, [
    { actions: 0, progress: 0, api_equivalent_usd: 0 },
    { actions: 1, progress: 50, api_equivalent_usd: 0.000175 },
    { actions: 2, progress: 100, api_equivalent_usd: 0.00035 },
  ]);
  assert.equal(result.model_usage.input_tokens, 200);
  assert.equal(result.model_usage.api_equivalent_usd, 0.00035);
  await rm(path.join(directory, 'runtime'), { recursive: true });
  await rename(directory, directory + '-moved');
  assert.deepEqual(await verifyRun(directory + '-moved'), result);
});

test('unfinished games retain peak progress and spending after the last milestone', async t => {
  const { directory, result } = await attempt(t, 'partial', 'metered', 'beneath-a-steel-sky');
  assert.equal(result.status, 'failure');
  assert.equal(result.progress.percent, 50);
  assert.equal(result.progress.won, false);
  assert.equal(result.progress.points.at(-1).api_equivalent_usd, 0.000175);
  assert.equal(result.model_usage.api_equivalent_usd, 0.000525);
  const local = await createResultsFeed({ runsDirectory: directory, registryDirectory: path.join(directory, 'empty'), localCosts: true })();
  assert.equal(local.games[0].id, 'beneath-a-steel-sky');
  const run = local.games[0].benchmarks[0].runs[0];
  assert.equal(run.api_equivalent_usd, 0.000525);
  assert.equal(run.tokens, 306);
  assert.deepEqual(run.token_breakdown, [300, 90, 6]);
  assert.deepEqual(run.points.map(p => p.tokens), [0, 102]);
  assert.doesNotMatch(JSON.stringify(local), /input_tokens|usd_per_million|game_state|runtime\//);
  assert.doesNotMatch(JSON.stringify(await fixedResult(directory)), /api_equivalent_usd|tokens|token_breakdown/);
  const other = await attempt(t, 'win');
  const summary = await aggregate([directory, other.directory]);
  assert.equal(summary.groups.length, 2);
  assert.equal(summary.groups[0].runs[0].api_equivalent_usd, 0.000525);
});

test('unreported decisions or missing model prices never yield a partial total', async t => {
  for (const [mode, snapshot] of [['gap', prices], ['metered', null]]) {
    const { directory, result } = await attempt(t, 'partial', mode, 'flight-of-the-amazon-queen', snapshot);
    assert.equal(result.model_usage.api_equivalent_usd, null);
    assert.ok(result.model_usage.reason);
    assert.equal(result.progress.percent, 50);
    await verifyRun(directory);
  }
});

test('missing progress, pre-won states, false endings and wrong sessions fail closed', async t => {
  for (const mode of ['missing', 'prewon', 'invalid', 'cross']) {
    const { result, directory } = await attempt(t, mode);
    assert.equal(result.status, 'infrastructure_error', mode);
    assert.ok(!result.progress.won);
    if (['missing', 'prewon'].includes(mode)) {
      assert.equal(result.progress.percent, null);
      assert.equal(result.usage.decisions, 0);
    }
    await verifyRun(directory);
  }
});

test('regrading rejects altered prices, usage, totals and native progress', async t => {
  const { directory, result } = await attempt(t, 'win');
  const evidenceFile = path.join(directory, 'game-evidence.json');
  const evidence = await json(evidenceFile);
  for (const change of [e => e.prices.usd_per_million.fixture.input++, e => e.samples.at(-1).progress.won = false]) {
    const copy = structuredClone(evidence);
    change(copy);
    await writeFile(evidenceFile, JSON.stringify(copy));
    await assert.rejects(verifyRun(directory), /evidence mismatch/);
  }
  await writeFile(evidenceFile, JSON.stringify(evidence));
  const file = path.join(directory, 'trajectory.jsonl');
  const events = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
  const save = () => writeFile(file, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  events.find(e => e.calls).calls[0].input_tokens++;
  await save();
  await assert.rejects(verifyRun(directory), /Cost does not match/);
  events.find(e => e.calls).calls[0].input_tokens--;
  result.model_usage.api_equivalent_usd = 0;
  events.at(-1).result = result;
  await save();
  await writeFile(path.join(directory, 'result.json'), JSON.stringify(result));
  await assert.rejects(verifyRun(directory), /metrics mismatch/);
});

test('meter distinguishes no calls from omissions and handles multiple models exactly', () => {
  const meter = createMeter({ ...prices, usd_per_million: { ...prices.usd_per_million,
    second: { input: 0.1, cached_input: 0.01, output: 1 } } });
  assert.equal(meter.add([]), 0);
  const call = { model: 'fixture', input_tokens: 1, cached_input_tokens: 1, output_tokens: 1 };
  assert.equal(meter.add([call, { ...call, model: 'second' }]), 0.00001151);
  assert.equal(meter.summary(true).api_equivalent_usd, null);
  assert.throws(() => meter.add([{ ...call, cached_input_tokens: 2 }]));
  assert.throws(() => meter.add([{ ...call, output_tokens: -1 }]));
  assert.throws(() => createMeter({ ...prices, date: 'yesterday' }));
  assert.throws(() => gameTask('../bad'));
});

test('local cost charts preserve sub-cent milestones and trailing spending', async () => {
  const { chartGeometry, usd, hasCost } = await import('../web/chart.js');
  const run = { actions: 18, api_equivalent_usd: 0.000525, points: [{ progress: 50, actions: 4, api_equivalent_usd: 0.000175 }] };
  assert.ok(hasCost(run));
  assert.equal(usd(run.api_equivalent_usd), '$0.001');
  assert.equal(usd(0.000000000456), '$0.000');
  assert.equal(usd(0), '$0.000');
  assert.equal(usd(1234.5675), '$1,234.568');
  assert.equal(usd(2.5), '$2.500');
  assert.equal(usd(null), 'Unknown');
  const geometry = chartGeometry(640, 380, [run], 'cost');
  assert.ok(geometry.xMax >= run.api_equivalent_usd && geometry.xMax < 0.001);
  assert.equal(hasCost({ ...run, api_equivalent_usd: null }), false);
  assert.equal(hasCost({ ...run, api_equivalent_usd: 0 }), false);
});

test('the observer declares no model calls and cannot claim completion', async t => {
  const { directory, result } = await attempt(t, 'partial', 'finish');
  assert.equal(result.progress.percent, 0);
  assert.equal(result.model_usage.api_equivalent_usd, null);
  assert.equal((await verifyRun(directory)).status, 'failure');
  const { spawnSync } = await import('node:child_process');
  const observer = spawnSync(process.execPath, [path.join(root, 'examples/observe-agent.js')], {
    input: '{"task":{"task_id":"queen.full.v1"}}\n{}\n', encoding: 'utf8',
  });
  assert.deepEqual(observer.stdout.trim().split('\n').map(JSON.parse), [
    { type: 'observe', usage: [] }, { type: 'finish', usage: [] },
  ]);
});

test('native wins during an unanswered request leave the total unknown', async t => {
  const { gradeGame } = await import('../src/full-game.js');
  const { directory, result } = await attempt(t, 'win');
  const evidence = await json(path.join(directory, 'game-evidence.json'));
  const task = await json(path.join(directory, 'task.json'));
  const events = (await readFile(path.join(directory, 'trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const lastRequest = events.findLastIndex(event => event.type === 'agent_request');
  const waiting = events.slice(0, lastRequest + 1);
  result.usage.submitted_actions = 1;
  const grade = gradeGame(task, result, waiting, evidence);
  assert.equal(grade.progress.percent, 100);
  assert.equal(grade.model_usage.api_equivalent_usd, null);
  evidence.samples.at(-1).progress.map_revision = 'e'.repeat(64);
  assert.throws(() => gradeGame(task, result, waiting, evidence), /progress sequence/);
});

test('standalone full games expose a private live row and transition to verified evidence', async t => {
  let snapshot, external;
  const { directory, result } = await attempt(t, 'partial', 'metered', 'flight-of-the-amazon-queen', prices,
    (config, output, task) => {
      const backend = new ScummWebBackend(config, output, task);
      const act = backend.act.bind(backend);
      const paths = { runsDirectory: output, registryDirectory: path.join(output, 'empty') };
      const feed = createResultsFeed({ ...paths, localCosts: true });
      backend.act = async (...args) => {
        const response = await act(...args);
        if (!snapshot) {
          for (let i = 0; i < 100; i++) {
            const version = (await feed()).games[0]?.benchmarks[0];
            if (version?.runs[0]?.points.at(-1)?.progress === 50) { snapshot = version; break; }
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          external = await createResultsFeed(paths)();
        }
        return response;
      };
      return backend;
    });
  assert.equal(external.games.length, 0);
  assert.equal(snapshot.runs[0].id, result.run_id);
  assert.equal(snapshot.runs[0].outcome, 'in_progress');
  assert.equal(snapshot.runs[0].api_equivalent_usd, 0.000175);
  assert.equal(snapshot.runs[0].actions, 1);
  assert.deepEqual(snapshot.runs[0].token_breakdown, [100, 30, 2]);
  assert.equal(snapshot.id, (await fixedResult(directory)).version.id);
  await assert.rejects(readFile(path.join(directory, 'live.json')), { code: 'ENOENT' });
});
