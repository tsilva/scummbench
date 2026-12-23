import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { root, json } from '../src/contracts.js';
import { McpClient, textResult } from '../src/process.js';
import { observeHistory, validObservation } from '../src/observe.js';

test('rejects invalid time selectors, encoder options and ranges before reading', async () => {
  for (const args of [null, [], { from_ms: 0, at_ms: 1 }, { at_ms: -1 }, { from_ms: 1.1 },
    { from_ms: 0, fps: 9 }, { from_ms: 0, fps: 0 }, { to_ms: 100 }, { format: 'video' },
    { at_ms: 0, fps: 1 }, { from_ms: 0, format: 'gif' }, { session_id: 'other' }, { path: '/tmp' }])
    assert.equal(Boolean(validObservation(args)), false);
  let reads = 0;
  const state = { frame: { history: { earliest_ms: 100, now_ms: 60100, fps: 8 } },
    session: { readFrames() { reads++; } } };
  for (const args of [{ at_ms: 99 }, { at_ms: 60101 }, { from_ms: 100, to_ms: 60101 },
    { from_ms: 100, to_ms: 100 }, { from_ms: 200, to_ms: 100 }, { from_ms: 100, fps: 8 }]) {
    const result = await observeHistory(state, args);
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).earliest_ms, 100);
  }
  assert.equal(reads, 0);
});

test('public MCP reads a frozen range, recovers timing after reconnect and isolates fresh sessions', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scummbench-history-'));
  let client;
  t.after(async () => { await client?.close(); await rm(dir, { recursive: true, force: true }); });
  await mkdir(path.join(dir, 'queen'));
  async function connect() {
    client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
      '--scummweb', path.join(root, 'test/fixtures/backend'), '--games', dir, '--data-dir', dir],
    { env: { SCUMMBENCH_RUNS_DIR: path.join(dir, 'runs') } });
    await client.connect();
  }
  const session = (operation, args) => client.call('session', { operation, ...args });
  const observe = args => client.call('observe', args);
  await connect();
  const start = textResult(await session('start', { game: 'flight-of-the-amazon-queen' }));
  assert.equal(start.history.now_ms, 0);
  const act = await client.call('act', { actions: [['w', 500], ['s'], ['w', 9500]] });
  const timing = JSON.parse(act.content.at(-1).text);
  assert.deepEqual(timing, { turn_start_ms: 0, now_ms: 10000, action_end_ms: [500, 500, 10000], earliest_ms: 0, fps: 8 });
  const range = await observe({ from_ms: 0, fps: 2 });
  const times = Array.from({ length: 20 }, (_, i) => 500 * i);
  assert.deepEqual(textResult(range).sample_ms, times);
  assert.deepEqual(range.content.slice(1).map(b => Number(Buffer.from(b.data, 'base64'))), times);
  assert.equal((await observe({ from_ms: -1 })).isError, true);
  assert.equal((await observe({ session_id: start.sessionId })).isError, true);
  assert.deepEqual((await observe({ at_ms: 10000 })).content[1], act.content.at(-2));
  assert.deepEqual((await observe()).content[1], act.content.at(-2));
  const status = textResult(await session('status'));
  assert.equal(status.lastTurn, 1);
  assert.equal(status.lastAction, 3);
  assert.equal(status.history.now_ms, 10000);
  await client.close();
  await connect();
  const restored = textResult(await session('resume', { run_id: start.runId, previous_session_id: start.sessionId }));
  assert.deepEqual(restored.history, status.history);
  assert.deepEqual(textResult(await session('recover')).timing, timing);
  assert.deepEqual((await observe({ at_ms: 500 })).content[1], range.content[2]);
  const next = textResult(await session('start', { restart: true }));
  assert.equal(next.history.now_ms, 0);
  assert.equal((await observe({ at_ms: 500 })).isError, true);
  const evidence = start.scummbench.run_directory;
  const { usage } = await json(path.join(evidence, 'mcp-run.json'));
  assert.equal(usage.decisions, 1);
  assert.equal(usage.observations, 7);
  assert.doesNotMatch(await readFile(path.join(evidence, 'mcp.jsonl'), 'utf8'), /"data":"/);
  await session('close');
});

const video = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264')
  && spawnSync('ffprobe', ['-version']).status === 0;
test('on-demand MP4 uses the requested rate and same sample sequence as PNGs', { skip: !video }, async () => {
  const png = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32',
    '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-']);
  const state = { frame: { width: 32, height: 32, history: { earliest_ms: 0, now_ms: 4100, fps: 8 } },
    session: { readFrames: times => times.map(ms => ({ ms, png })) } };
  const args = { from_ms: 100, to_ms: 4100, fps: 2.5 };
  const frames = await observeHistory(state, args);
  const result = await observeHistory(state, { ...args, format: 'video' });
  assert.deepEqual(textResult(result).sample_ms, textResult(frames).sample_ms);
  const clip = result.content[1].resource;
  assert.equal(clip.mimeType, 'video/mp4');
  const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries',
    'stream=nb_read_frames,avg_frame_rate,duration', '-of', 'json', 'pipe:0'], { input: Buffer.from(clip.blob, 'base64') }));
  assert.equal(info.streams[0].nb_read_frames, '10');
  assert.equal(info.streams[0].avg_frame_rate, '5/2');
  assert.equal(Number(info.streams[0].duration), 4);
});
