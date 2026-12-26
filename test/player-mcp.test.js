import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, readFile, rm, cp, writeFile } from 'node:fs/promises';
import { decodeActions } from '../src/player-mcp.js';
import { root, json } from '../src/contracts.js';
import { McpClient, textResult } from '../src/process.js';
import { actionMetrics } from '../src/action-log.js';
import { spectatorResource } from '../src/spectator.js';
import { headlessTimeline } from '../src/headless-replay.js';

function verifyMetrics(rows, usage) {
  const update = actionMetrics();
  let totals;
  for (const row of rows) totals = update(row);
  for (const [key, value] of Object.entries(totals)) assert.equal(usage[key], value, key);
  assert.equal(totals.submitted_actions, totals.gestures + totals.stopped + totals.failed + totals.skipped + totals.unknown);
}

test('strict tuple grammar, coordinates, keys and cumulative limits', () => {
  const decode = tuples => decodeActions(tuples, { width: 320, height: 200 });
  assert.deepEqual(decode([['mc', 9, 8, 'double'], ['md', 0, 0, 11, 9], ['kp', ['Shift','a'], 100],
    ['kt', 'Hi!'], ['mm', 1, 1], ['w', 0], ['s']]), [
    { type: 'click', x: 9, y: 8, mode: 'double', button: 'left' },
    { type: 'drag', from_x: 0, from_y: 0, x: 11, y: 9, button: 'left' },
    { type: 'key', keys: ['Shift','a'], hold_ms: 100 }, { type: 'keyboard', text: 'Hi!' },
    { type: 'move', x: 1, y: 1 }, { type: 'wait', ms: 0 }, { type: 'screenshot' }
  ]);
  for (const invalid of [[], [['m', 0, 0]], [['k']], [['mc', 0, 200]], [['mm', -1, 1]], [['md', 0, 0, 320, 0]],
    [['mc', 1, 2, null]], [['kp', []]], [['kp', ['a', 'A']]], [['kp', 'Enter', 0]], [['kp', 9]],
    [['kt', '']], [['kt', '\u0000']], [['kt', 'x'.repeat(257)]],
    [['w', 10001]], [['w', 10000], ['w', 10000], ['w', 1]], [['s', 1]], [['save']], [{ type: 'click' }],
    Array(33).fill(['m']), Array(9).fill(['s'])]) assert.throws(() => decode(invalid));
});

test('headless uses only the public player protocol', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scummbench-player-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['src','package.json']) await cp(path.join(root, name), path.join(dir, name), { recursive: true });
  const games = path.join(dir, 'games');
  await mkdir(path.join(games, 'sky'), { recursive: true });
  const client = new McpClient(process.execPath, [path.join(dir, 'src/cli.js'), 'mcp', '--scummweb',
    path.join(root, 'test/fixtures/backend'), '--games', games, '--data-dir', path.join(dir, 'profile')]);
  t.after(() => client.close());
  assert.equal((await client.connect()).serverInfo.name, 'scummbench');
  assert.deepEqual((await client.request('tools/list')).tools.map(t => t.name), ['list_games','session','act','observe']);
  const session = (operation, rest = {}) => client.call('session', { operation, ...rest });
  const act = (...actions) => client.call('act', { actions });
  assert.equal((await client.call('observe')).isError, true);
  assert.equal((await client.call('status')).isError, true);
  assert.equal((await act(['s'])).isError, true);
  const game = textResult(await client.call('list_games')).games[0].slug;
  for (const extra of [{ mode: 'beginning' }, { runtime: 'realtime' }, { slot: 1 }])
    assert.equal((await session('start', { game, ...extra })).isError, true);
  const start = await session('start', { game });
  const info = textResult(start);
  assert.equal(info.runtime, 'headless');
  assert.equal(info.inputVersion, 2);
  assert.deepEqual(info.controls, []);
  assert.equal(info.menu, false);
  assert.equal(info.viewerOpen, false);
  assert.deepEqual(info.scummbench.tools, ['list_games', 'session', 'act', 'observe']);
  assert.ok(!info.sourceRevision.mcp_tools);
  assert.equal((await session('open_viewer')).isError, true);
  assert.equal((await session('save', { slot: 1 })).isError, true);
  assert.equal(info.scummbench.mediated, true);
  assert.equal(start.content[1].type, 'image');
  assert.equal((await act(['mc', 1, 1], ['kp', []])).isError, true);
  assert.equal((await act({ type: 'wait', ms: 1 })).isError, true);
  assert.deepEqual((await act(['s'])).content, [start.content[1]]);
  const result = await act(['mc', 10, 10], ['kp','a'], ['w', 25], ['s'], ['s'], ['md', 1, 2, 4, 5], ['kt','test'], ['s']);
  assert.deepEqual(result.content.map(b => b.type), ['image', 'text', 'image']);
  assert.equal(result.content[1].text, 'unchanged');
  const automatic = await act(['w', 1]);
  assert.equal(automatic.content[0].type, 'image');
  const recovery = await session('recover');
  assert.deepEqual(textResult(recovery), { turn: 3, first: 10, actions: [{ type: 'wait', ms: 1 }],
    states: ['executed'], completed: 1 });
  assert.deepEqual(recovery.content.slice(1), automatic.content);
  const earlier = await session('recover', { turn: 2 });
  assert.equal(textResult(earlier).completed, 8);
  assert.deepEqual(earlier.content.slice(1), [result.content[0], result.content[0], result.content[2]]);
  for (const turn of [0, 1.5, '2', 4]) assert.equal((await session('recover', { turn })).isError, true);
  assert.equal((await session('status', { turn: 2 })).isError, true);
  const rejected = await act(['mm', 5, 15], ['kp', []]);
  assert.equal(rejected.isError, true);
  assert.deepEqual(await session('recover'), recovery); // Malformed tuples never reach the log.
  assert.equal(textResult(await session('status')).sessionId, info.sessionId);
  assert.equal(textResult(await session('close')).phase, 'idle');
  assert.equal((await session('recover')).isError, true);
  assert.equal((await act(['s'])).isError, true);
  const read = name => path.join(info.scummbench.run_directory, name);
  const manifest = await json(read('mcp-run.json'));
  assert.equal(manifest.usage.submitted_actions, 10);
  assert.equal(manifest.input_version, 2);
  assert.equal(manifest.usage.decisions, 3);
  assert.equal(manifest.usage.gestures, 10);
  assert.equal(manifest.usage.observations, 6);
  const trace = await json(read('recording.json'));
  assert.equal(trace.tick, 7);
  const rows = (await readFile(read('trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  verifyMetrics(rows, manifest.usage);
  const replay = headlessTimeline({ target: 'sky', actions: 10 }, trace, rows);
  assert.equal(replay.actions.length, 10);
  assert.equal(replay.actions[1].type, 'click');
  assert.equal(replay.actions[2].keys, undefined);
});

async function lifecycleFixture(t, stopTick) {
  const dir = await mkdtemp(path.join(tmpdir(), 'scummbench-lifecycle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'sky'));
  const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
    '--scummweb', path.join(root, 'test/fixtures/backend'), '--games', dir, '--data-dir', dir,
    ...(stopTick ? ['--stop-condition', JSON.stringify({ synthetic: stopTick })] : [])],
  { env: { SCUMMBENCH_RUNS_DIR: path.join(dir, 'evidence') } });
  t.after(() => client.close());
  await client.connect();
  const session = (operation, args) => client.call('session', { operation, ...args });
  const start = textResult(await session('start', { game: 'beneath-a-steel-sky' }));
  return { dir, client, session, start, evidence: start.scummbench.run_directory };
}

test('omitted start fields keep the current game, scope, turn and evidence until explicit restart', async t => {
  const { session, client, start, evidence } = await lifecycleFixture(t);
  await client.call('act', { actions: [['w', 10]] });
  const turn = await session('recover');
  for (const args of [{ run_id: start.runId }, {}, { game: start.game }]) {
    const current = textResult(await session('start', args));
    assert.equal(current.sessionId, start.sessionId);
    assert.equal(current.scummbench.run_id, start.scummbench.run_id);
    assert.equal(current.lastTurn, 1);
    assert.deepEqual(await session('recover'), turn);
  }
  for (const args of [{ game: 'flight-of-the-amazon-queen' }, { run_id: '12345678-1234-1234-1234-123456789012' }]) {
    assert((await session('start', args)).isError);
    assert.deepEqual(await session('recover'), turn);
  }
  const next = textResult(await session('start', { restart: true }));
  assert.equal(next.game, start.game);
  assert.equal(next.runId, start.runId);
  assert.notEqual(next.sessionId, start.sessionId);
  assert.notEqual(next.scummbench.run_id, start.scummbench.run_id);
  assert.equal(next.lastTurn, 0);
  assert.equal((await json(path.join(evidence, 'mcp-run.json'))).reason, 'new_session');
  await session('close');
});

test('an opening match seals the evidence before the start reply', async t => {
  const { session, start, dir, evidence } = await lifecycleFixture(t, 1);
  assert.equal(start.phase, 'ended');
  const manifest = await json(path.join(evidence, 'mcp-run.json'));
  assert.equal(manifest.status, 'stopped');
  assert.equal(manifest.usage.game_ms, 0);
  assert.equal(manifest.mechanics_session_id, start.sessionId);
  assert.equal((await json(path.join(dir, 'result.json'))).success, true);
  assert.equal((await json(path.join(evidence, 'recording.json'))).tick, 1);
  assert.equal(textResult(await session('start')).sessionId, start.sessionId);
  assert((await session('start', { restart: true })).isError);
  await session('close');
  assert.deepEqual(await json(path.join(evidence, 'mcp-run.json')), manifest);
});

for (const conflict of ['recording.json', 'result.json.png']) {
  test(`a conflict writing ${conflict} preserves a private native match without certifying success`, async t => {
    const { session, client, dir, evidence } = await lifecycleFixture(t, 2);
    const trace = path.join(conflict === 'recording.json' ? evidence : dir, conflict);
    await writeFile(trace, 'reserved', { flag: 'wx' });
    const response = await client.call('act', { actions: [['w', 9000], ['s']] });
    assert(response.isError);
    assert.doesNotMatch(JSON.stringify(response), /synthetic|private_event|native_match/);
    const receipt = await json(path.join(dir, 'result.json'));
    assert.equal(receipt.success, false);
    assert.equal(receipt.reason, 'incomplete_evidence');
    assert.equal(receipt.native_match.condition.synthetic, 2);
    assert.equal((await json(path.join(evidence, 'mcp-run.json'))).status, 'incomplete');
    assert.deepEqual(textResult(await session('recover')).states, ['stopped', 'skipped']);
    assert(!(await session('close')).isError);
    assert.equal(await readFile(trace, 'utf8'), 'reserved');
    assert.equal((await json(path.join(evidence, 'mcp-run.json'))).status, 'incomplete');
  });
}

test('private stop conditions interrupt a batch without leaking telemetry or replaying skipped inputs', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scummbench-trial-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'sky'));
  const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
    '--scummweb', path.join(root, 'test/fixtures/backend'), '--games', dir, '--data-dir', dir,
    '--stop-condition', '{"synthetic":2}'], { env: { SCUMMBENCH_RUNS_DIR: path.join(dir, 'evidence') } });
  t.after(() => client.close());
  await client.connect();
  const start = textResult(await client.call('session', { operation: 'start', game: 'beneath-a-steel-sky' }));
  const result = await client.call('act', { actions: [['w', 10], ['mm', 9, 8], ['s']] });
  assert.deepEqual(textResult(result), { phase: 'ended' });
  const file = name => path.join(start.scummbench.run_directory, name);
  const sealed = await json(file('mcp-run.json'));
  assert.equal(sealed.status, 'stopped');
  assert.equal(sealed.reason, 'terminal');
  assert.equal(sealed.usage.submitted_actions, 3);
  assert.equal(sealed.usage.game_ms, 10);
  assert.equal((await json(file('headless.json'))).live, false);
  assert.equal((await json(file('recording.json'))).tick, (await json(path.join(dir, 'result.json'))).terminal_tick);
  const trajectory = await readFile(file('trajectory.jsonl'), 'utf8');
  assert.equal(JSON.parse(trajectory.trim().split('\n').at(-1)).type, 'clock');
  assert.equal((await client.call('act', { actions: [['w', 1]] })).isError, true);
  const status = textResult(await client.call('session', { operation: 'status' }));
  assert.equal(status.phase, 'ended');
  const recovered = textResult(await client.call('session', { operation: 'recover' }));
  assert.deepEqual(recovered.states, ['executed', 'skipped', 'skipped']);
  assert.doesNotMatch(JSON.stringify(recovered), /synthetic|private_event/);
  const activity = JSON.parse((await spectatorResource(status.scummbench.run_id, 'actions', true)).data);
  assert.deepEqual(activity.map(a => a.state), ['done', 'skipped', 'skipped']);
  assert.doesNotMatch(JSON.stringify([start, result, status]), /synthetic|private_event/);
  await client.call('session', { operation: 'close' });
  assert.deepEqual(await json(file('mcp-run.json')), sealed);
  assert.equal(await readFile(file('trajectory.jsonl'), 'utf8'), trajectory);
  const receipt = await json(path.join(dir, 'result.json'));
  assert.equal(receipt.session_id, start.sessionId);
  assert.equal(receipt.action_sequences, 1);
  assert.equal(receipt.success, true);
  const log = await readFile(path.join(dir, 'runs', start.sessionId + '.jsonl'), 'utf8');
  const [, begin, end] = log.trim().split('\n').map(JSON.parse);
  assert.equal(begin.total, 3);
  assert.equal(end.state, 'stopped');
  assert.equal(end.steps.length, 1);
  const replay = await json(path.join(start.scummbench.run_directory, 'headless.json'));
  assert.equal(replay.run.actions, 1);
  assert.equal(replay.run.submitted, 3);
  const dirEvidence = start.scummbench.run_directory;
  const { usage } = await json(path.join(dirEvidence, 'mcp-run.json'));
  assert.deepEqual([usage.submitted_actions, usage.gestures, usage.skipped], [3, 1, 2]);
  const rows = (await readFile(path.join(dirEvidence, 'trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  verifyMetrics(rows, usage);
  const trace = await json(path.join(dirEvidence, 'recording.json'));
  const timeline = headlessTimeline({ target: 'sky', actions: 3 }, trace, rows);
  assert.deepEqual(timeline.actions.map(a => a.state), ['replayed', 'skipped', 'skipped']);
  assert.throws(() => headlessTimeline({ target: 'sky' }, trace, rows.filter(r => r.type !== 'outcome')), /Missing gesture outcome/);
});

test('a partial wait has one terminal frame and consumes only its elapsed time across all projections', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scummbench-tick-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'sky'));
  const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
    '--scummweb', path.join(root, 'test/fixtures/backend'), '--games', dir, '--data-dir', dir,
    '--stop-condition', '{"synthetic":2}'], { env: { SCUMMBENCH_RUNS_DIR: path.join(dir, 'evidence') } });
  t.after(() => client.close());
  await client.connect();
  const session = operation => client.call('session', { operation });
  const start = textResult(await client.call('session', { operation: 'start', game: 'beneath-a-steel-sky' }));
  const result = await client.call('act', { actions: [['w', 9000], ['mc', 1, 2], ['s']] });
  assert.deepEqual(textResult(result), { phase: 'ended' });
  assert.equal(result.content[1].type, 'image');
  const recovered = await session('recover');
  assert.deepEqual(recovered.content[1], result.content[1]);
  const receipt = textResult(recovered);
  assert.deepEqual(receipt.states, ['stopped', 'skipped', 'skipped']);
  assert.equal(receipt.completed, 0);
  assert.equal(receipt.actions[0].ms, 9000);
  assert.equal(receipt.stopped_ms, 10);
  assert.doesNotMatch(JSON.stringify([result, recovered]), /synthetic|private_event/);
  const feed = JSON.parse((await spectatorResource(start.scummbench.run_id, 'actions', true)).data);
  assert.deepEqual(feed.map(a => a.state), receipt.states);
  assert.equal(feed[0].ms, 10);
  await session('close');
  const evidence = start.scummbench.run_directory;
  const { usage } = await json(path.join(evidence, 'mcp-run.json'));
  assert.deepEqual([usage.decisions, usage.gestures, usage.stopped, usage.skipped], [1, 0, 1, 2]);
  const rows = (await readFile(path.join(evidence, 'trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  verifyMetrics(rows, usage);
  const trace = await json(path.join(evidence, 'recording.json'));
  assert.equal((await json(path.join(dir, 'result.json'))).terminal_tick, trace.tick);
  const journal = await readFile(path.join(dir, 'runs', start.sessionId + '.jsonl'), 'utf8');
  assert.deepEqual(JSON.parse(journal.trim().split('\n').at(-1)).steps,
    [{ index: 0, type: 'wait', state: 'stopped', elapsed_ms: 10 }]);
  const replay = () => headlessTimeline({ target: 'sky', actions: 3 }, trace, rows);
  const timeline = replay();
  assert.deepEqual(timeline.actions.map(a => a.state), receipt.states);
  assert.equal(timeline.actions[0].ms, 10);
  assert.deepEqual(timeline.actions.map(a => a.stepMs), [0, 10, 10]);
  const outcome = rows.find(row => row.type === 'outcome');
  for (const value of [undefined, -1, 11, 9000]) {
    outcome.stopped_ms = value;
    assert.throws(replay, /Invalid/);
  }
  outcome.stopped_ms = 10;
  delete outcome.phase;
  assert.throws(replay, /Invalid interrupted/);
});

test('repeated transport requests do not repeat input', async () => {
  const { actionReplies } = await import('../src/action-replies.js');
  const replies = actionReplies();
  let count = 0;
  const submit = async () => ++count;
  assert.deepEqual(await Promise.all([1, 1].map(id => replies.execute(id, ['x'], submit))), [1, 1]);
  assert.equal((await replies.execute(1, ['other'], submit)).isError, true);
  assert.equal(await replies.execute(2, ['x'], submit), 2);
  assert.equal((await replies.execute(1, ['x'], submit)).isError, true);
  assert.equal(count, 2);
});

test('menu preview and cancel do not advance the replay clock', () => {
  const hash = 'f'.repeat(64);
  const frame = tick => ({ type: 'observation', tick, image: { sha256: hash } });
  const decision = (...actions) => ({ type: 'decision', decision: { type: 'act', actions } });
  const game = { target: 'ft-demo', checks: [[1, 0], [2, 100]], tick: 2, elapsed: 100 };
  const menu = decision({ type: 'click', mode: 'menu', x: 2, y: 3, duration: 682 });
  const cancel = decision({ type: 'key', keys: ['Escape'], duration: 0 });
  const drag = decision({ type: 'drag', x: 12, y: 22, from_x: 2, from_y: 3, duration: 100 });
  const rows = [frame(1), menu, frame(1), cancel, frame(1), drag, frame(2)];
  const { frames, actions } = headlessTimeline(game, game, rows);
  assert.deepEqual(frames.map(f => f.tick), [1, 2]);
  assert.deepEqual(actions.map(a => a.received), [0, 0, 100]);
  assert.equal(actions[2].from_x, 2);
  assert.throws(() => headlessTimeline(game, game, [frame(1), drag, frame(1), drag, frame(2)]));
});

test('a failed menu copy is recoverable but a failed live step retires the worker', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scummbench-fault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'ft-demo'));
  const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
    '--scummweb', path.join(root, 'test/fixtures/backend'), '--games', dir, '--data-dir', dir],
  { env: { SCUMMBENCH_RUNS_DIR: path.join(dir, 'evidence') } });
  t.after(() => client.close());
  await client.connect();
  const session = (operation, rest) => client.call('session', { operation, ...rest });
  const act = (...actions) => client.call('act', { actions });
  const start = await session('start', { game: 'full-throttle-demo' });
  assert.equal(textResult(start).menu, true);
  const readError = result => {
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /Private/);
    return JSON.parse(result.content[0].text);
  };
  const menu = ['mc', 50, 20, 'menu'];
  assert.equal(readError(await act(menu)).completed, 0);
  assert.deepEqual((await act(['s'])).content[0], start.content[1]);
  const prefix = await act(['w', 10], menu, ['w', 1]);
  assert.equal(readError(prefix).completed, 1);
  const recovery = await session('recover');
  assert.deepEqual(readError(recovery).states, ['executed', 'failed', 'skipped']);
  assert.deepEqual(recovery.content.slice(1), prefix.content.slice(1));
  assert.equal(textResult(await session('status')).phase, 'ready');
  assert.equal(Buffer.from((await act(['s'])).content[0].data, 'base64')[0], 2);
  const failed = await act(['w', 1], ['w', 4999], ['w', 1]);
  assert.equal(readError(failed).completed, 1);
  const lost = readError(await session('recover'));
  assert.deepEqual(lost.states, ['executed', 'unknown', 'skipped']);
  assert.equal(lost.first, 7);
  assert.equal(lost.completed, 1);
  assert.deepEqual(await session('recover', { turn: 3 }), recovery);
  const info = textResult(start).scummbench;
  const feed = JSON.parse((await spectatorResource(info.run_id, 'actions', true)).data);
  assert.deepEqual(feed.map(r => r.n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(feed.map(r => r.state), ['failed', 'done', 'done', 'failed', 'skipped',
    'done', 'done', 'unknown', 'skipped']);
  const stopped = await session('status');
  assert.equal(stopped.isError, true);
  assert.equal(JSON.parse(stopped.content[0].text).phase, 'error');
  assert.equal((await act(['s'])).isError, true);
  assert.equal(textResult(await session('close')).phase, 'idle');
  const { usage } = await json(path.join(info.run_directory, 'mcp-run.json'));
  assert.deepEqual([usage.submitted_actions, usage.gestures, usage.decisions, usage.failed, usage.skipped, usage.unknown],
    [9, 4, 4, 2, 2, 1]);
  const rows = (await readFile(path.join(info.run_directory, 'trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  verifyMetrics(rows, usage);
  assert.deepEqual(rows.filter(row => row.type === 'submission').map(row => row.first), [1, 2, 3, 6, 7]);
  assert.deepEqual(rows.filter(row => row.type === 'outcome').flatMap(row => row.states),
    feed.map(row => row.state === 'done' ? 'executed' : row.state));
});

test('preflight and preview failures keep IDs across replay and recovery without exposing typed text', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scummbench-journal-'));
  const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
    '--scummweb', path.join(root, 'test/fixtures/backend'), '--games', dir, '--data-dir', dir],
  { env: { SCUMMBENCH_RUNS_DIR: path.join(dir, 'evidence') } });
  t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
  await mkdir(path.join(dir, 'ft-demo'));
  await client.connect();
  const session = (operation, rest) => client.call('session', { operation, ...rest });
  const act = (...actions) => client.call('act', { actions });
  const { scummbench, lastTurn } = textResult(await session('start', { game: 'full-throttle-demo' }));
  assert.equal(lastTurn, 0);
  assert.equal((await session('recover')).isError, true);
  assert.equal((await act(['kt','private'], ['kp','@missing'])).isError, true);
  const rejected = JSON.parse((await session('recover')).content[0].text);
  assert.deepEqual(rejected.states, ['skipped', 'skipped']);
  assert.equal((await act(['kt','private'], ['mc',2,3,'menu'], ['s'])).isError, true);
  await act(['s']);
  const status = textResult(await session('status'));
  assert.deepEqual([status.lastTurn, status.lastInputTurn, status.lastAction], [3, 2, 6]);
  const prior = JSON.parse((await session('recover', { turn: status.lastInputTurn })).content[0].text);
  assert.deepEqual(prior.states, ['executed', 'failed', 'skipped']);
  assert.equal(prior.first, 3);
  assert.equal(prior.actions[0].text, 'private');
  const feed = JSON.parse((await spectatorResource(scummbench.run_id, 'actions', true)).data);
  assert.doesNotMatch(JSON.stringify(feed), /private|@missing/);
  await session('close');
  const file = name => path.join(scummbench.run_directory, name);
  const { usage } = await json(file('mcp-run.json'));
  const rows = (await readFile(file('trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  verifyMetrics(rows, usage);
  assert.deepEqual([usage.submitted_turns, usage.decisions, usage.gestures], [3, 2, 2]);
  const recording = await json(file('recording.json'));
  assert.equal(recording.tick, 2);
  const replay = headlessTimeline({ target: 'ft-demo', actions: 6 }, recording, rows);
  assert.doesNotMatch(JSON.stringify(replay), /private|@missing/);
  assert.deepEqual(replay.actions.map(a => [a.n, a.turn, a.state]),
    feed.map(a => [a.n, a.turn, a.state === 'done' ? 'replayed' : a.state]));
  rows.find(row => row.type === 'outcome').states = ['skipped', 'executed'];
  assert.throws(() => headlessTimeline({ target: 'ft-demo' }, recording, rows), /Invalid gesture outcome/);
});

test('a failed close export releases the game and marks its manifest incomplete', async t => {
  const { session, evidence } = await lifecycleFixture(t);
  await writeFile(path.join(evidence, 'recording.json'), 'reserved', { flag: 'wx' });
  const reply = await session('close');
  assert.equal(reply.isError, true);
  assert.equal(JSON.parse(reply.content[0].text).recording, 'failed');
  assert.doesNotMatch(JSON.stringify(reply), /reserved|EEXIST|recording.json/);
  const manifest = await json(path.join(evidence, 'mcp-run.json'));
  assert.equal(manifest.status, 'incomplete');
  assert.equal(manifest.reason, 'recording_failed');
  assert.equal(textResult(await session('status')).phase, 'idle');
  assert.equal(textResult(await session('start', { game: 'beneath-a-steel-sky' })).phase, 'ready');
  await session('close');
});
