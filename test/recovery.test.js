import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { root, json } from '../src/contracts.js';
import { McpClient, textResult } from '../src/process.js';
import { headlessTimeline } from '../src/headless-replay.js';
import { spectatorResource } from '../src/spectator.js';

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'scummbench-recovery-'));
  const backend = path.join(dir, 'backend');
  await cp(path.join(root, 'test/fixtures/backend'), backend, { recursive: true });
  await mkdir(path.join(dir, 'ft-demo'));
  const clients = new Set();
  t.after(async () => {
    await Promise.all([...clients].map(c => c.close()));
    await rm(dir, { recursive: true, force: true });
  });
  async function connect() {
    const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
      '--scummweb', backend, '--games', dir, '--data-dir', dir],
    { env: { SCUMMBENCH_RUNS_DIR: path.join(dir, 'runs') } });
    clients.add(client);
    await client.connect();
    return {
      session: (operation, extra) => client.call('session', { operation, ...extra }),
      act: (...actions) => client.call('act', { actions }),
      async disconnect() { await client.close(); clients.delete(client); }
    };
  }
  const a = await connect();
  const start = textResult(await a.session('start', { game: 'full-throttle-demo', run_id: randomUUID() }));
  const file = name => path.join(start.scummbench.run_directory, name);
  const resume = { run_id: start.runId, previous_session_id: start.sessionId };
  return { a, start, file, connect, backend, resume };
}

test('a gateway crash inside a batch restores only the proven prefix, once', async t => {
  const { a, start, file, connect, resume } = await setup(t);
  const b = await connect();
  assert.equal((await b.session('resume', resume)).isError, true);
  const lost = await a.act(['w', 20], ['s'], ['w', 4998], ['w', 99]);
  assert.equal(lost.isError, true);
  const journal = file('trajectory.jsonl');
  const rows = async () => (await readFile(journal, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual((await rows()).filter(row => row.type === 'checkpoint').map(row => row.n), [1, 2]);
  await appendFile(journal, '{"type":"check');
  const state = textResult(await a.session('status'));
  assert.equal(state.sessionId, start.sessionId);
  assert.notEqual(state.serverPid, start.serverPid);
  assert.deepEqual(state.recovery, { reason: 'gateway', turn: 1, restoredThrough: 2, tick: 2, lastUnknown: 3 });
  const receipt = await a.session('recover');
  assert.deepEqual(JSON.parse(receipt.content[0].text).states, ['executed', 'executed', 'unknown', 'skipped']);
  assert.deepEqual(receipt.content[1], (await a.act(['s'])).content[0]);
  assert.deepEqual(JSON.parse((await spectatorResource(start.scummbench.run_id, 'actions', true)).data)
    .map(row => row.state), ['done', 'done', 'unknown', 'skipped', 'done']);
  await a.disconnect();
  assert.equal(textResult(await b.session('resume', resume)).recovery.restoredThrough, 5);
  assert.deepEqual(await b.session('recover', { turn: 1 }), receipt);
  assert.ok(!(await b.act(['w', 42])).isError);
  textResult(await b.session('close'));
  const { usage } = await json(file('mcp-run.json'));
  assert.deepEqual([usage.submitted_actions, usage.gestures, usage.unknown, usage.skipped, usage.decisions], [6, 4, 1, 1, 3]);
  const trace = await json(file('recording.json'));
  assert.equal(trace.tick, 3);
  assert.equal(headlessTimeline({ target: 'ft-demo', actions: 6 }, trace, await rows()).frames.length, 3);
  assert.equal((await b.session('resume', resume)).isError, true);
});

for (const fault of ['journal', 'native']) test('resume rejects changed ' + fault + ' evidence before accepting input', async t => {
  const { a, backend, file, connect, resume } = await setup(t);
  assert.ok(!(await a.act(['w', 20])).isError);
  await a.disconnect();
  if (fault === 'journal') {
    const log = file('trajectory.jsonl');
    await writeFile(log, (await readFile(log, 'utf8')).replace('"ms":20', '"ms":21'));
  } else {
    const module = path.join(backend, 'agent-backbone/src/headless.js');
    await writeFile(module, (await readFile(module, 'utf8')).replace('digest: String(tick)', 'digest: String(tick === 2 ? 99 : tick)'));
  }
  const before = await readFile(file('trajectory.jsonl'), 'utf8');
  const b = await connect();
  assert.equal((await b.session('resume', resume)).isError, true);
  assert.equal((await b.act(['w', 1])).isError, true);
  assert.equal(await readFile(file('trajectory.jsonl'), 'utf8'), before);
});
