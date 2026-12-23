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
  assert.deepEqual(decode([['m', 9, 8, 3], ['m', 4], ['m'], ['k', 'Shift', 'A'], ['k'], ['w', 0], ['s']]), [
    { type: 'mouse', x: 9, y: 8, buttons: 3 }, { type: 'mouse', buttons: 4 }, { type: 'mouse', buttons: 0 },
    { type: 'keyboard', keys: ['Shift', 'a'] }, { type: 'keyboard', keys: [] }, { type: 'wait', ms: 0 }, { type: 'screenshot' }
  ]);
  for (const invalid of [[], [['m', 8]], [['m', 0, 200]], [['m', -1, 1]], [['m', 320, 0]], [['m', null]],
    [['m', 1, 2, 1.5]], [['k', 'Control', 'a']], [['k', 'a', 'A']], [['k', 'Meta']], [['k', 9]],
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
  assert.equal(info.viewerOpen, false);
  assert.deepEqual(info.scummbench.tools, ['list_games', 'session', 'act']);
  assert.ok(!info.sourceRevision.mcp_tools);
  assert.equal((await session('open_viewer')).isError, true);
  assert.equal((await session('save', { slot: 1 })).isError, true);
  assert.equal(info.scummbench.mediated, true);
  assert.equal(start.content[1].type, 'image');
  assert.equal((await act(['m', 1, 1, 1], ['k', 'bad'])).isError, true);
  assert.equal((await act({ type: 'wait', ms: 1 })).isError, true);
  assert.deepEqual((await act(['s'])).content, [start.content[1]]);
  const result = await act(['m', 10, 10, 1], ['k','a'], ['w', 25], ['s'], ['s'], ['m'], ['k'], ['s']);
  assert.deepEqual(result.content.map(b => b.type), ['image', 'text', 'image']);
  assert.equal(result.content[1].text, 'unchanged');
  assert.deepEqual((await act(['w', 1])).content, []);
  assert.equal(textResult(await session('status')).sessionId, info.sessionId);
  assert.equal(textResult(await session('close')).phase, 'idle');
  assert.equal((await act(['s'])).isError, true);
  const read = name => path.join(info.scummbench.run_directory, name);
  const manifest = await json(read('mcp-run.json'));
  assert.equal(manifest.usage.submitted_actions, 10);
  const trace = await json(read('recording.json'));
  assert.equal(trace.tick, 4);
  const rows = (await readFile(read('trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const replay = headlessTimeline({ target: 'sky', actions: 10 }, trace, rows);
  assert.equal(replay.actions.length, 10);
  assert.equal(replay.actions[1].buttons, 1);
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
  const result = await client.call('act', { actions: [['w', 10], ['m', 9, 8], ['s']] });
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
