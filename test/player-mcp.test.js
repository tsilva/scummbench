import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, readFile, rm, cp } from 'node:fs/promises';
import { decodeActions } from '../src/player-mcp.js';
import { root, json } from '../src/contracts.js';
import { McpClient, textResult } from '../src/process.js';
import { headlessTimeline } from '../src/headless-replay.js';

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
  assert.deepEqual((await client.request('tools/list')).tools.map(t => t.name), ['list_games','session','act']);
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
  assert.deepEqual(info.scummbench.tools, ['list_games', 'session', 'act']);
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
  assert.deepEqual(await session('recover'), automatic);
  const rejected = await act(['mm', 5, 15], ['kp', []]);
  assert.equal(rejected.isError, true);
  assert.deepEqual(await session('recover'), rejected);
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
  const replay = headlessTimeline({ target: 'sky', actions: 10 }, trace, rows);
  assert.equal(replay.actions.length, 10);
  assert.equal(replay.actions[1].type, 'click');
  assert.equal(replay.actions[2].keys, undefined);
});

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
  assert.equal((await client.call('act', { actions: [['w', 1]] })).isError, true);
  const status = textResult(await client.call('session', { operation: 'status' }));
  assert.equal(status.phase, 'ended');
  assert.doesNotMatch(JSON.stringify([start, result, status]), /synthetic|private_event/);
  await client.call('session', { operation: 'close' });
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
  assert.deepEqual(await session('recover'), prefix);
  assert.equal(textResult(await session('status')).phase, 'ready');
  assert.equal(Buffer.from((await act(['s'])).content[0].data, 'base64')[0], 2);
  const failed = await act(['w', 1], ['w', 4999], ['w', 1]);
  assert.equal(readError(failed).completed, 1);
  assert.deepEqual(await session('recover'), failed);
  const stopped = await session('status');
  assert.equal(stopped.isError, true);
  assert.equal(JSON.parse(stopped.content[0].text).phase, 'error');
  assert.equal((await act(['s'])).isError, true);
  assert.equal(textResult(await session('close')).phase, 'idle');
});
