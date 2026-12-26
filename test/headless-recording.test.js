import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { headlessBackend } from '../src/headless-mcp.js';
import { headlessRows } from '../src/headless-library.js';

async function setup(t, fault) {
  const directory = await mkdtemp(path.join(tmpdir(), 'bench-recording-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = name => path.join(directory, name);
  await mkdir(file('screenshots'));
  await mkdir(file('sky'));
  await mkdir(file('agent-backbone/src'), { recursive: true });
  const fixture = new URL('./fixtures/backend/agent-backbone/src/headless.js', import.meta.url).href;
  await writeFile(file('agent-backbone/src/headless.js'), `
    export { inputProfile, planGestures } from '${fixture}';
    import { createHeadlessPool as base } from '${fixture}';
    export async function createHeadlessPool() {
      const pool = await base();
      const fault = ${JSON.stringify(fault)};
      let attempt = 0;
      return { async start(...args) {
        if (++attempt > 2) throw Error('Too many retries');
        const session = await pool.start(...args);
        return { ...session,
          async act(...args) {
            const frame = await session.act(...args);
            frame.blocks = [attempt === 2 && fault === 'diverge' ? 'changed' : 'checkpoint'];
            return frame;
          },
          async finish() {
            if (attempt === 1 && ['once', 'diverge'].includes(fault)) throw Error('private worker failure');
            const trace = await session.finish();
            trace.input.blocks = ['checkpoint', 'tail'];
            trace.input.version = 2;
            if (fault === 'truncated') trace.input.error = 'clock limit';
            if (fault === 'changed') trace.input.blocks[0] = 'changed';
            return trace;
          }
        };
      } };
    }`);
  const backend = await headlessBackend({ directory, games: directory });
  const manifest = { directory, run_id: randomUUID(), usage: { submitted_actions: 0 }, started_at: new Date().toISOString() };
  await backend.call('session', { operation: 'start', game: 'beneath-a-steel-sky' }, manifest);
  t.after(() => backend.finish());
  await backend.call('act', { session_id: backend.status().sessionId, actions: [{ type: 'wait', ms: 10 }, { type: 'screenshot' }] });
  const journal = async () => (await readFile(file('trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const checkpoints = (await journal()).filter(row => row.type === 'checkpoint');
  assert.deepEqual(checkpoints.map(row => row.proof.blocks), [['checkpoint'], undefined]);
  return { directory, backend, journal, file, usage: manifest.usage, row: async () => (await headlessRows(directory, false))[0] };
}

for (const fault of ['none', 'once']) test('recording preserves durable blocks and action accounting with fault ' + fault, async t => {
  const { backend, journal, row, usage, file } = await setup(t, fault);
  await backend.finish();
  const entry = await row();
  assert.equal(entry.recording, fault === 'once' ? 'recovered' : 'ready');
  assert.equal(entry.playable, true);
  assert.equal(entry.blocks, 1);
  assert.equal(entry.actions, 2);
  assert.equal(usage.submitted_actions, 2);
  const rows = await journal();
  assert.equal(rows.filter(r => r.type === 'submission').length, 1);
  assert.deepEqual(rows.filter(r => r.type === 'restored').map(r => r.reason), fault === 'once' ? ['recording'] : []);
  assert.equal(rows.at(-1).type, 'clock');
  assert.deepEqual(JSON.parse(await readFile(file('recording.json'))).input.blocks, ['checkpoint', 'tail']);
});

for (const fault of ['truncated', 'changed', 'diverge', 'storage']) test('recording fails closed on ' + fault, async t => {
  const { directory, backend, file, row, journal, usage } = await setup(t, fault);
  if (fault === 'storage') await writeFile(file('recording.json'), 'existing');
  await assert.rejects(backend.finish());
  const entry = await row();
  assert.equal(entry.recording, 'failed');
  assert.equal(entry.recordingError, fault === 'storage' ? 'storage' : 'recovery');
  assert.equal(entry.actions, 2);
  assert.equal(usage.submitted_actions, 2);
  assert.equal(entry.playable, false);
  assert.ok(!(await journal()).some(r => r.type === 'clock'));
  assert.ok(!(await readdir(directory)).some(name => name.startsWith('.recording-')));
  if (fault === 'storage') assert.equal(await readFile(file('recording.json'), 'utf8'), 'existing');
  else await assert.rejects(readFile(file('recording.json')), { code: 'ENOENT' });
});

test('recording recovery is separate from live gameplay and redacts private diagnostics', async t => {
  const { backend, file, row } = await setup(t, 'none');
  await backend.finish();
  const meta = JSON.parse(await readFile(file('headless.json')));
  meta.live = true;
  Object.assign(meta.run, { recording: 'recovering', recording_error: 'private path', recording_tick: -10 });
  await writeFile(file('headless.json'), JSON.stringify(meta));
  const pending = await row();
  assert.equal(pending.live, false);
  assert.equal(pending.playable, false);
  assert.equal(pending.recording, 'recovering');
  assert.equal(pending.recordingError, undefined);
  assert.equal(pending.checkpointTick, undefined);
});
