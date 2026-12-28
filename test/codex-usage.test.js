import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { McpClient, textResult } from '../src/process.js';
import { root, json } from '../src/contracts.js';
import { usageReporter } from '../src/codex-usage.js';

const key = 'scummbench.dev/usage';
const line = (type, payload) => JSON.stringify({ type, payload }) + '\n';
const tokens = n => ({ input_tokens: 100*n, cached_input_tokens: 40*n, output_tokens: 5*n, total_tokens: 105*n });
const call = { model: 'test-model', input_tokens: 100, cached_input_tokens: 40, output_tokens: 5, service_tier: 'standard' };
const request = (name, args = {}) => ({ id: 1, method: 'tools/call', params: { name, arguments: args } });

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'agentscumm-usage-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions/2026/06/01');
  await mkdir(dir, { recursive: true });
  const id = randomUUID(), scope = randomUUID();
  const file = path.join(dir, 'rollout-date-' + id + '.jsonl');
  const usage = (n, changes) => line('token_usage_record', { thread_id: id, response_id: 'response-' + n, turn_id: 't',
    usage: tokens(1), thread_token_usage: tokens(n), ...changes });
  await writeFile(file, line('session_meta', { id, model_provider: 'openai' })
    + line('turn_context', { turn_id: 't', model: call.model, instructions: 'private' }) + usage(1));
  const env = { CODEX_HOME: home, CODEX_THREAD_ID: id };
  const reporter = (config = {}) => {
    const report = usageReporter({ env, settle: 0, ...config });
    return async (name, args) => {
      const message = request(name, args);
      await report(message);
      return message.params._meta?.[key];
    };
  };
  return { home, file, env, usage, reporter, scope, start: { operation: 'start', run_id: scope } };
}

test('collector sends only new usage and preserves unrelated metadata', async t => {
  const { file, env, usage, start } = await fixture(t);
  const report = usageReporter({ env, settle: 0 });
  const send = async (name, args) => {
    const msg = request(name, args);
    msg.params._meta = { keep: true, [key]: 'spoofed' };
    await report(msg);
    const response = msg;
    assert.equal(response.params._meta.keep, true);
    assert.deepEqual(response.params.arguments, msg.params.arguments);
    return response.params._meta[key];
  };
  assert.equal(await send('status'), undefined);
  assert.deepEqual(await send('session', start), { provider: 'openai', sequence: 1, calls: [] });
  await appendFile(file, usage(2) + usage(2));
  assert.deepEqual(await send('act', { actions: [] }), { provider: 'openai', sequence: 2, calls: [call] });
  assert.deepEqual((await send('session', start)).calls, []);
  await appendFile(file, line('turn_context', { turn_id: 'next', model: 'new-model', service_tier: 'priority' })
    + usage(3, { turn_id: 'next' }));
  assert.deepEqual((await send('session', { operation: 'close' })).calls, [{ ...call, model: 'new-model', service_tier: 'priority' }]);
  assert.equal(await send('status'), undefined);
});

test('prepared scope resolves a stripped host and retries incomplete lines exactly once', async t => {
  const { home, file, usage, reporter, env, scope, start } = await fixture(t);
  await writeFile(path.join(home, scope), env.CODEX_THREAD_ID);
  const send = reporter({ env: { CODEX_HOME: home }, directory: home });
  assert.deepEqual((await send('session', start)).calls, []);
  await appendFile(file, usage(2).slice(0, -1));
  assert.deepEqual((await send('observe')).calls, []);
  await appendFile(file, '\n' + usage(3));
  assert.deepEqual((await send('status')).calls, [call, call]);
  await appendFile(file, '{');
  assert.equal((await send('session', { operation: 'close' })).calls, null);
});

test('missing, foreign, truncated and inconsistent usage stays unknown', async t => {
  const { file, usage, reporter, env, start } = await fixture(t);
  const absent = reporter({ env: { ...env, CODEX_THREAD_ID: randomUUID() } });
  assert.equal((await absent('session', start)).calls, null);
  const cases = [usage(3), usage(2, { thread_id: randomUUID() }), usage(1, { usage: tokens(2) }),
    line('event_msg', { type: 'token_count', info: { total_token_usage: tokens(2) } }), 'bad json\n', ''];
  for (const data of cases) {
    await writeFile(file, line('session_meta', { id: env.CODEX_THREAD_ID, model_provider: 'openai' })
      + line('turn_context', { turn_id: 't', model: call.model }) + usage(1));
    const send = reporter();
    assert.deepEqual((await send('session', start)).calls, []);
    if (data) await appendFile(file, data);
    else await writeFile(file, '');
    assert.equal((await send('session', { operation: 'close' })).calls, null);
  }
});

test('opted-in standalone Codex MCP excludes the prefix and meters new calls through close', async t => {
  const { home, file, env, usage } = await fixture(t);
  const games = path.join(home, 'games');
  await mkdir(path.join(games, 'sky'), { recursive: true });
  const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp',
    '--scummweb', path.join(root, 'test/fixtures/backend'), '--games', games, '--data-dir', path.join(home, 'profile')],
  { env: { ...env, SCUMMBENCH_RUNS_DIR: path.join(home, 'runs'), SCUMMBENCH_CODEX_USAGE: '1',
    SCUMMBENCH_PLAYER: JSON.stringify({ name: 'TestCodex', version: 'test', commit_id: null, dirty: null }) } });
  t.after(() => client.close());
  await client.connect();
  const info = textResult(await client.call('session', { operation: 'start', game: 'beneath-a-steel-sky' }));
  await appendFile(file, line('turn_context', { turn_id: 't', model: 'gpt-5.4' }) + usage(2));
  await client.call('act', { actions: [['w', 10]] });
  await appendFile(file, usage(3));
  await client.call('session', { operation: 'close' });
  const run = await json(path.join(info.scummbench.run_directory, 'mcp-run.json'));
  assert.deepEqual(run.model_usage, { source: 'agent-reported', input_tokens: 200, cached_input_tokens: 80,
    output_tokens: 10, api_equivalent_usd: 0.00047, reason: null });
});
