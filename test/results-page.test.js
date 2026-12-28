import { artwork, games } from '../web/catalog.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { summary } from '../web/replay-model.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { validateResults, selectBenchmark, stepVertices, actionsToFinish } from '../web/results-model.js';
import { chartGeometry, budgetGrid, compareRuns, metrics, reading, runSuffix, tableCost, tokenLabel, publishedSeries, replaySeries, gameAttempts, fullGameAttempts, followAttempt } from '../web/chart.js';
import { sampleResults, demoResults } from '../web/sample-data.js';

const fixture = () => structuredClone(sampleResults);

test('run list and replay share a short ID without duplicating an existing label', () => {
  const id = '12345678-0000-4000-8000-000000000000';
  assert.equal(runSuffix('Codex', id), ' #12345678');
  assert.equal(runSuffix('Archived run 12345678', 'archive-' + id), '');
});

test('one game history merges matching recordings and sorts all versions and live runs by timestamp', () => {
  const first = { id: 'a', date: '2026-01-01', finished_at: '2026-01-01T10:12:30Z' };
  const second = { id: 'b', date: '2026-01-01', finished_at: '2026-01-01T10:12:31Z' };
  const game = { id: 'one', benchmarks: [{ id: 'old', runs: [first] }, { id: 'new', runs: [second] }] };
  const recording = { id: 'a', game: 'one', started: '2026-01-01T10:00:00Z' };
  const live = { id: 'c', game: 'one', live: true, started: '2026-01-01T10:12:29Z' };
  const local = { id: 'd', game: 'one', headless: true, started: '2026-01-01T11:00:00Z' };
  const rows = gameAttempts(game, [recording, live, local, { ...live, id: 'e', game: 'two' }]);
  assert.deepEqual(rows.map(row => row.run?.id ?? row.recording.id), ['d', 'b', 'a', 'c']);
  assert.equal(rows[2].recording, recording);
  assert.equal(rows[2].version.id, 'old');
  assert.equal(rows[3].recording.live, true);
  assert.deepEqual(gameAttempts({ id: 'one', benchmarks: [] }, [live]).map(row => row.recording), [live]);
});

test('dashboard history preserves individual full-game versions with the latest attempt first', () => {
  const run = date => ({ category: 'full-game', date });
  const games = [{ id: 'one', benchmarks: [
    { id: 'older', runs: [run('2026-01-01'), { category: 'short-task', date: '2026-01-05' }] },
    { id: 'newer', runs: [run('2026-01-03')] },
  ] }, { id: 'two', benchmarks: [{ id: 'other', runs: [run('2026-01-02')] }] }];
  const history = fullGameAttempts(games);
  assert.deepEqual(history.map(item => item.version.id), ['newer', 'other', 'older']);
  assert.deepEqual(history.filter(item => item.game === games[0]).map(item => item.version.id), ['newer', 'older']);
});

test('the selected benchmark never includes another version or game', () => {
  const data = validateResults(fixture());
  const current = selectBenchmark(data, 'flight-of-the-amazon-queen', 'sample-v2');
  assert.deepEqual(current.runs.map(run => run.id), ['r3', 'r2', 'r1']);
  const previous = selectBenchmark(data, current.game.id, 'sample-v1');
  assert.deepEqual(previous.runs.map(run => run.id), ['r0', 'early']);
  assert.equal(previous.benchmark.contract.progress_revision, 'sample-progress-1');
  assert.deepEqual(selectBenchmark(data, 'beneath-a-steel-sky').runs, []);
  assert.deepEqual(selectBenchmark({ games: [] }).runs, []);
});

test('steps hold the earlier progress until the next observed action count', () => {
  const run = { actions: 80, points: [{ actions: 10, progress: 15 }, { actions: 50, progress: 40 }] };
  assert.deepEqual(stepVertices(run), [
    { actions: 10, progress: 15 }, { actions: 50, progress: 15 },
    { actions: 50, progress: 40 }, { actions: 80, progress: 40 },
  ]);
  // No invented (0, 0) baseline or projected completion for missing evidence.
  assert.equal(stepVertices(run)[0].actions, 10);
  assert.equal(stepVertices(run).at(-1).progress, 40);
});

test('unfinished action totals never become actions to finish', () => {
  const runs = selectBenchmark(fixture(), 'flight-of-the-amazon-queen', 'sample-v2').runs;
  assert.equal(actionsToFinish(runs[0]), 380);
  assert.equal(actionsToFinish(runs[2]), null);
});

test('counts-only legacy evidence never invents milestone geometry or completion', () => {
  const data = fixture(), run = data.games[0].benchmarks[0].runs[0];
  run.evidence_status = 'actions_only'; run.points = []; run.outcome = 'stopped';
  run.completion_verified = false; run.completion_actions = null;
  validateResults(data);
  assert.deepEqual(stepVertices(run), []);
  assert.equal(actionsToFinish(run), null);
  run.completion_verified = true;
  assert.throws(() => validateResults(data));
});

test('summary records keep unknown actions null and never infer ending action counts', () => {
  const data = fixture(), run = data.games[0].benchmarks[0].runs[0];
  run.evidence_status = 'summary_only'; run.points = []; run.actions = null;
  run.progress_percent = 29; run.outcome = 'stopped'; run.completion_verified = false;
  run.completion_actions = null; run.missing_data = ['Action ledger unavailable'];
  validateResults(data);
  assert.equal(actionsToFinish(run), null);
  run.progress_percent = 100; run.completion_verified = true; run.outcome = 'completed';
  validateResults(data);
  assert.equal(actionsToFinish(run), null);
  run.completion_actions = 0;
  assert.throws(() => validateResults(data));
});

test('reject mixed or missing version contracts, duplicate IDs and malformed dates', () => {
  for (const change of [
    data => { delete data.games[0].benchmarks[0].contract.progress_revision; },
    data => { data.games[0].benchmarks[1].id = data.games[0].benchmarks[0].id; },
    data => { data.games[0].benchmarks[0].runs[1].id = 'r3'; },
    data => { data.games[0].benchmarks[0].runs[0].date = '2026-02-30'; },
  ]) {
    const data = fixture(); change(data); assert.throws(() => validateResults(data));
  }
});

test('reject unverified 100%, false completion, regressions and action overflow', () => {
  for (const change of [
    run => { run.completion_verified = false; },
    run => { run.points.at(-1).progress = 99; },
    run => { run.points[1].progress = 101; },
    run => { run.points[2].progress = 5; },
    run => { run.points[2].actions = 1; },
    run => { run.actions = 100; },
    run => { run.actions = 400; },
  ]) {
    const data = fixture(); change(data.games[0].benchmarks[0].runs[0]);
    assert.throws(() => validateResults(data));
  }
});

test('chart domain fits zero-action and long runs without mixing progress and action units', () => {
  for (const width of [350, 1280]) {
    const runs = selectBenchmark(fixture()).runs;
    const geometry = chartGeometry(width, 380, runs);
    assert.ok(geometry.xMax >= 600);
    assert.equal(geometry.y(100), geometry.plot.top);
    assert.equal(geometry.y(0), geometry.plot.bottom);
    assert.ok(geometry.x(380) < geometry.x(540));
    assert.ok(Number.isFinite(chartGeometry(width, 380, [{ actions: 0 }]).x(0)));
    assert.ok(chartGeometry(width, 380, [{ actions: 0 }]).unit >= 1);
  }
});

test('dashboard serves the local explorer on loopback and refuses writes', async t => {
  const child = spawn(process.execPath, ['src/cli.js', 'dashboard', '--port', '0'], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'exit'); } });
  const url = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('Preview did not start')), 5000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/ScummBench results: (http:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const page = await fetch(url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<script type="module" src="\.\/spectator\.js">/);
  const localModule = await (await fetch(url + 'spectator.js')).text();
  assert.match(localModule, /from '\.\/app\.js'/);
  assert.match(html, /Progress vs actions/);
  assert.match(html, /Game Library/);
  assert.match(html, /id="game-runs"/);
  assert.match(html, /Run comparison/);
  assert.match(html, /<select id="metric"/);
  assert.match(html, /role="tooltip"/);
  assert.doesNotMatch(html, /activity-chart|Runs by date|run-labels/);
  assert.doesNotMatch(html, /Readme \/ License|View chart data|id="benchmark"|id="headless-rows"/);
  assert.match(html, /id="live-panel"/);
  assert.match(html, /Total API cost/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const snapshot = validateResults(await (await fetch(`${url}results.json`)).json());
  assert.equal(snapshot.publication.mode, 'snapshot');
  assert.match(snapshot.revision, /^[a-f0-9]{64}$/);
  for (const route of ['package.json', 'runs/private/result.json', '%2e%2e%2fREADME.md']) assert.equal((await fetch(`${url}${route}`)).status, 404);
  assert.equal((await fetch(url, { method: 'POST', body: 'test' })).status, 405);
});

test('live attempts sort first, follow the current run and respect pinned selections', () => {
  const run = (id, live, date) => ({ id, live, date, category: 'full-game' });
  const attempts = fullGameAttempts([{ id: 'one', benchmarks: [
    { id: 'final', runs: [run('a', false, '2026-02-01')] },
    { id: 'active', runs: [run('b', true, '2026-01-31')] },
  ] }]);
  assert.equal(attempts[0].run.id, 'b');
  assert.equal(followAttempt(attempts, 'a', true).run.id, 'b');
  assert.equal(followAttempt(attempts, 'a', false).run.id, 'a');
  assert.equal(followAttempt(attempts, undefined, true, 'other'), undefined);
  attempts[0].run.live = false;
  assert.equal(followAttempt(attempts, 'b', true).version.id, 'active');
});

test('the library includes recognized games beyond the playable collection and keeps edition identities', () => {
  const ids = new Set(games.map(game => game.id));
  assert.equal(ids.size, games.length);
  assert.ok(ids.size >= 341);
  assert.ok(ids.has('3-skulls-of-the-toltecs'));
  assert.ok(ids.has('indiana-jones-and-the-last-crusade'));
  assert.ok(ids.has('flight-of-the-amazon-queen'));
  assert.equal(artwork, 'https://games.scummweb.tsilva.eu/artwork/');
  for (const game of games) {
    assert.ok(game.title && game.summary);
    assert.doesNotMatch(game.tags, /Import your copy/);
    for (const path of [game.hero, game.poster]) assert.match(path, /^([a-f0-9]{64})\/[\w.-]+\.webp(?:\?v=\1)?$/);
  }
});

test('hover compares all live runs with three past runs at a shared budget', () => {
  const { benchmark: { runs } } = selectBenchmark(validateResults(demoResults()), 'beneath-a-steel-sky');
  const more = [{ ...runs[0], id: 'live2' }, { ...runs[3], id: 'better', tokens: 26000, points: runs[3].points.slice(0, -1) },
    { ...runs[2], id: 'missing', tokens: null }];
  const series = compareRuns([...runs, ...more], 'perToken');
  assert.deepEqual(series.map(s => s.badge), ['LIVE', 'LIVE', '#1', '#2', '#3']);
  assert.equal(series.at(-1).run.id, 'better');
  const example = compareRuns(runs, 'perToken');
  assert.deepEqual(budgetGrid(example, metrics.perToken), Array.from({ length: 28 }, (_, i) => (i + 1) * 1000));
  assert.deepEqual(example.map(s => reading(s, 12000, metrics.perToken).value.toFixed(2)), ['5.33', '3.67', '2.67', '0.92']);
  assert.equal(reading(example[0], 0, metrics.perToken), undefined);
  assert.equal(reading(example[0], 21001, metrics.perToken), undefined);
  assert.equal(reading(example[0], 21000, metrics.perToken).value, 81 / 21);
  const dollars = compareRuns(runs, 'perDollar');
  assert.equal(reading(dollars[0], 13, metrics.perDollar).value, 81 / 13);
  assert.equal(reading(dollars[0], 0, metrics.perDollar), undefined);
  const actions = compareRuns(runs, 'actions');
  assert.equal(reading(actions[0], 392, metrics.actions).progress, 48);
  assert.equal(reading(actions[0], 393, metrics.actions).progress, 64);
});

test('missing, zero and inconsistent usage cannot fabricate efficiency curves', () => {
  const run = { actions: 3, tokens: 0, api_equivalent_usd: 0,
    points: [{ actions: 2, progress: 5, tokens: 0, api_equivalent_usd: 0 }] };
  for (const metric of ['perToken', 'perDollar']) assert.deepEqual(compareRuns([run], metric), []);
  assert.equal(reading(compareRuns([run], 'actions')[0], 1, metrics.actions), undefined);
  for (const tokens of [null, -1, 1, NaN]) {
    const bad = { ...run, points: [{ ...run.points[0], tokens }] };
    assert.deepEqual(compareRuns([bad], 'tokens'), []);
  }
  assert.deepEqual(compareRuns([{ ...run, points: [] }], 'actions'), []);
});

test('replay usage counts cached tokens once and excludes incomplete windows', () => {
  const replay = { started: '2026-01-01', actions: [{}, {}], duration: 100, finished: true,
    points: [{ at: 2, actions: 1, progress: 3, cost: 0.1 }],
    usage: [{ at: 1, tokens: [100, 70, 5], cost: 0.1 }, { at: 5, tokens: [75, 0, 5], cost: 0.2 },
      { at: 100, tokens: null, cost: 0.2 }] };
  const series = replaySeries(replay);
  assert.equal(series.tokens, 185);
  assert.deepEqual(series.token_breakdown, [175, 70, 10]);
  assert.equal(series.points[0].tokens, 105);
  assert.equal(series.api_equivalent_usd, 0.2);
  assert.equal(compareRuns([series], 'actions')[0].badge, 'Replay');
  const partial = replaySeries({ ...replay, finished: false, stream: { base: 50, start: 4 } });
  assert.equal(partial.tokens, null);
  assert.equal(partial.token_breakdown, null);
  assert.equal(partial.actions, 52);
  assert.equal(replaySeries({ ...replay, usage: [] }).tokens, null);
});

test('the runs page loads a validated recording index with browser-only live state and no video', async () => {
  const replay = { schema: 1, id: '00000000-0000-0000-0000-000000000001', game: 'example',
    agent: 'Fixture', version: null, started: '2026-01-01T00:00:00.000Z', duration: 1000, offset: 0,
    finished: true, size: 10, video: '0'.repeat(64), actions: [], points: [{ at: 0, progress: 0, actions: 0, cost: null }],
    usage: [], gaps: [], idle: [] };
  const bytes = JSON.stringify(replay);
  const index = createHash('sha256').update(bytes).digest('hex');
  const item = { ...summary(replay, index), live: false };
  const series = await publishedSeries(item, async url => {
    assert.ok(url.endsWith('/' + index + '.json'));
    return new Response(bytes);
  });
  assert.equal(series.points[0].progress, 0);
  assert.equal(series.live, false);
  assert.equal(series.tokens, null);
  await assert.rejects(publishedSeries({ ...item, agent: 'Changed' }, async () => new Response(bytes)), /Invalid replay/);
});

test('run table shortens counts and trims only fractional dollar zeros', () => {
  assert.deepEqual([0, 999, 1000, 12345, 21000, 999949, 999950, 1000000, 1260000, null, -1].map(tokenLabel),
    ['0', '999', '1k', '12.3k', '21k', '999.9k', '1M', '1M', '1.3M', 'Unknown', 'Unknown']);
  assert.deepEqual([null, -1, 0, 0.0001, 0.0005, 0.031, 1.20, 13, 1000, 1000.010].map(tableCost),
    ['Unknown', 'Unknown', '$0', '<$0.001', '$0.001', '$0.031', '$1.2', '$13', '$1,000', '$1,000.01']);
  const { runs } = selectBenchmark(demoResults(), 'beneath-a-steel-sky');
  for (const { tokens, token_breakdown: [input, cached, output] } of runs) {
    assert.equal(input + output, tokens);
    assert.ok(cached <= input);
  }
});
