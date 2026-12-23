import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { McpClient, ProtocolError, TimeoutError, textResult } from '../src/process.js';
import { root } from '../src/contracts.js';

test('late results and errors expire once without consuming later calls', async t => {
  // Hold the first two responses until the third request arrives. No race
  // between the fixture starting and the two local deadlines.
  const client = new McpClient(process.execPath, ['-e', `
    const send = response => console.log(JSON.stringify(response));
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id } = JSON.parse(line);
      if (id === 3) {
        send({ id: 2, error: { code: -32603, message: 'late' } });
        send({ id: 1, result: 'late' });
        send({ id, result: 'current' });
      } else if (id === 4) send({ id: 1, result: 'duplicate' });
    });
  `]);
  t.after(() => client.close());
  await assert.rejects(client.request('ping', {}, 5), TimeoutError);
  await assert.rejects(client.request('ping', {}, 5), TimeoutError);
  assert.equal(await client.request('ping'), 'current');
  assert.equal(client.failure, undefined);
  await assert.rejects(client.request('ping'), ProtocolError);
});

test('interactive gateway mediates concurrent calls and owns a private externalized journal', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'scummbench-gateway-'));
  let client;
  t.after(async () => { await client?.close(); await rm(directory, { recursive: true, force: true }); });
  await mkdir(path.join(directory, 'sky'));
  const store = path.join(directory, 'runs');
  // Keep the synthetic session away from any configured results publisher.
  for (const item of ['src', 'package.json']) {
    await cp(path.join(root, item), path.join(directory, item), { recursive: true });
  }
  client = new McpClient(process.execPath, [path.join(directory, 'src/gateway-worker.js'), '--scummweb',
    path.join(root, 'test/fixtures/backend'), '--games', directory],
  { env: { SCUMMBENCH_RUNS_DIR: store } });
  await client.connect();
  const status = textResult(await client.call('status'));
  assert.equal(status.scummbench.mediated, true);
  assert.equal(status.scummbench.results_owner, 'scummbench');
  assert.equal(status.scummbench.run_id, null);
  await client.call('session', { operation: 'start', game: 'beneath-a-steel-sky' });
  const results = await Promise.all([client.call('status'), client.call('status')]);
  assert.equal(textResult(results[0]).scummbench.run_id, textResult(results[1]).scummbench.run_id);
  await client.call('observe');
  const current = textResult(await client.call('status')).scummbench;
  await client.call('session', { operation: 'close' });
  const manifest = JSON.parse(await readFile(path.join(current.run_directory, 'mcp-run.json'), 'utf8'));
  assert.equal(manifest.status, 'stopped');
  assert.equal(manifest.usage.observations, 1);
  assert.equal(manifest.usage.tool_errors, 0);
  assert.equal(manifest.official_eligible, false);
  assert.equal(manifest.results_owner, 'scummbench');
  const trajectory = await readFile(path.join(current.run_directory, 'mcp.jsonl'), 'utf8');
  assert.ok(trajectory.includes('screenshots/'));
  assert.ok(!trajectory.includes('iVBOR'));
  assert.equal((await readdir(path.join(current.run_directory, 'screenshots'))).length, 1);
});

test('MCP rejects retired host flags before resolving any checkout', async () => {
  const { prepareGateway } = await import('../src/gateway.js');
  for (const args of [['--runtime', 'realtime'], ['--', '--base-url', 'http://localhost'], ['--import-only']])
    await assert.rejects(prepareGateway(args), /Unknown option|unexpected argument/i);
});
