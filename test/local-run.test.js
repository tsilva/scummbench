import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as post } from 'node:http';
import { pathToFileURL } from 'node:url';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { McpClient, textResult } from '../src/process.js';
import { createResultsFeed, interactiveResult } from '../src/results-feed.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { root, json, digest } from '../src/contracts.js';
import { resolveGame } from '../src/local-run.js';

async function fixture(t) {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'scummbench-names-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bench = path.join(temp, 'scummbench'), web = path.join(temp, 'scummweb');
  const agents = path.join(bench, 'local/agents');
  await mkdir(agents, { recursive: true });
  for (const item of ['src', 'examples', 'schemas', 'tasks', 'web', 'package.json']) {
    await cp(path.join(root, item), path.join(bench, item), { recursive: true });
  }
  await cp(path.join(root, 'test/fixtures/backend'), web, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: web, stdio: 'pipe' });
  git('init');
  git('add', '--all');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-m', 'synthetic backbone');
  const cli = (args, status = 0, env = {}) => {
    const result = spawnSync(process.execPath, [path.join(bench, 'src/cli.js'), ...args], { cwd: temp,
      env: { PATH: process.env.PATH, HOME: temp, NODE_TEST_CONTEXT: 'child-v8', ...env },
      encoding: 'utf8', timeout: 20000 });
    assert.equal(result.status, status, result.stderr || result.stdout);
    return status === 2 ? result.stderr : JSON.parse(result.stdout);
  };
  return { temp, web, bench, agents, cli };
}

test('two names resolve the live catalog and built-in agent from any working directory', async t => {
  const { cli, bench } = await fixture(t);
  const slug = 'flight-of-the-amazon-queen';
  assert.deepEqual(cli(['games']), [{ name: 'queen', slug }]);
  assert.deepEqual(cli(['agents']), ['observer']);
  assert.deepEqual(cli(['doctor']).launchable_games, [slug]);
  const args = ['run', '--game', 'queen', '--agent', 'observer'];
  const first = cli(args, 1);
  assert.equal(first.game, slug);
  assert.equal(first.reason, 'agent_stopped');
  assert.equal(first.model_usage.api_equivalent_usd, 0);
  assert.equal(path.dirname(first.directory), path.join(bench, 'runs'));
  assert.equal(cli(['verify', '--run', first.directory]).run_id, first.run_id);
  const second = cli(args, 1);
  assert.notEqual(first.directory, second.directory);
  assert.equal(first.task_sha256, second.task_sha256);
  assert.equal(resolveGame('Flight of the Amazon Queen', [slug]), slug);
  assert.match(cli(['run', '--game', 'sky', '--agent', 'observer'], 2), /unavailable/);
  assert.match(cli(['run', '--game', 'queen', '--agent', 'node'], 2), /Unknown agent/);
});

test('named profiles select adjacent prices and respect explicit files and pinned backends', async t => {
  const { cli, temp, web, agents, bench } = await fixture(t);
  const profile = path.join(agents, 'my-agent.json');
  const rates = path.join(agents, 'my-agent.prices.json');
  const config = path.join(bench, 'local/full-game.json');
  await writeFile(profile, JSON.stringify({ command: process.execPath, label: 'Metered', args: [path.join(root, 'test/fixtures/agent.js'), 'metered'] }));
  await writeFile(rates, JSON.stringify({ date: '2026-01-01', usd_per_million: { fixture: { input: 2, cached_input: 0.5, output: 10 } } }));
  cli(['init-config', '--scummweb', web, '--base-url', 'https://cli.invalid', '--out', config]);
  assert.deepEqual(cli(['agents']), ['my-agent', 'observer']);
  const named = cli(['run', '--game', 'queen', '--agent', 'my-agent'], 1);
  assert.equal(named.backend.base_url, 'https://cli.invalid');
  assert.equal(named.model_usage.api_equivalent_usd, 0.000525);
  const out = path.join(temp, 'manual');
  const manual = cli(['run', '--game', 'flight-of-the-amazon-queen', '--agent', profile,
    '--backend', config, '--out', out, '--prices', rates], 1);
  assert.equal(manual.directory, out);
  assert.equal(manual.task_sha256, named.task_sha256);
  assert.deepEqual(manual.model_usage, named.model_usage);
  await writeFile(rates, '{}');
  assert.match(cli(['run', '--game', 'queen', '--agent', 'my-agent'], 2), /price sheet/);
  await writeFile(config, JSON.stringify({ ...await json(config), scummweb_revision: 'f'.repeat(40) }));
  assert.match(cli(['games'], 2), /pinned revision/);
});

test('a local executable can be selected without a JSON profile', { skip: process.platform === 'win32' }, async t => {
  const { agents, cli, temp } = await fixture(t);
  const script = path.join(agents, 'simple');
  await writeFile(script, '#!/bin/sh\nread -r line\necho \'{"type":"finish","usage":[]}\'\n', { mode: 0o700 });
  const args = ['run', '--game', 'queen', '--agent', 'simple'];
  const run = cli(args, 1, { SCUMMBENCH_RUNS_DIR: path.join(temp, 'private') });
  assert.equal(run.agent.label, 'simple');
  assert.equal(run.reason, 'agent_stopped');
  assert.equal(path.dirname(run.directory), path.join(temp, 'private'));
  await writeFile(script + '.json', '{}');
  assert.match(cli(args, 2), /share that name/);
});

test('stored interactive results preserve costs, start mode and archive identity', async t => {
  const { temp } = await fixture(t);
  const { createMeter, interactiveSummary } = await import('../src/meter.js');
  const player = { name: 'fixture-player', version: '1.0.0', commit_id: 'a'.repeat(40), dirty: false };
  const game = 'flight-of-the-amazon-queen';
  const prices = { date: '2026-01-01', usd_per_million: { fixture: { input: 2, cached_input: 0.5, output: 10 } } };
  const at = n => new Date(1700000000000 + n).toISOString();
  async function archiveFixture(id, mode, priced) {
    const directory = path.join(temp, id);
    await mkdir(directory);
    const meter = createMeter(prices);
    const calls = [{ model: 'fixture', input_tokens: 100, cached_input_tokens: 30, output_tokens: 2 }];
    const charge = batch => ({ type: 'model_usage', timestamp: at(batch * 2), calls, batch, cumulative_usd: meter.add(calls) });
    const events = [
      { type: 'mcp_request', timestamp: at(0), params: { name: 'session', arguments: { operation: 'start', game, mode } } },
      { type: 'mcp_request', timestamp: at(2), params: { name: 'act', arguments: { actions: [{ type: 'click' }] } } },
      ...(priced ? [charge(1), charge(2)] : [])
    ];
    const progress = JSON.stringify({ timestamp: at(3), session_id: id, progress: { state: 'tracked', game,
      percent: 50, completed: 2, total: 4, won: false, map_revision: 'f'.repeat(64) } }) + '\n';
    const revision = { dirty: false, commit_id: 'a'.repeat(40) };
    const manifest = { kind: 'interactive_mcp', run_id: id, mechanics_session_id: id, game_id: game,
      started_at: at(0), finished_at: at(5), category: 'full-game', track: 'unspecified', launch_mode: mode,
      scummbench: revision, scummweb: revision, agent: { ...player, label: player.name }, prices,
      status: 'stopped', reason: 'session_closed', usage: { submitted_actions: 1 },
      model_usage: interactiveSummary(meter, {}, 'session_closed'), progress_capture: { state: 'available', sha256: digest(progress) } };
    await writeFile(path.join(directory, 'run.json'), JSON.stringify(manifest));
    await writeFile(path.join(directory, 'progress.jsonl'), progress);
    await writeFile(path.join(directory, 'trajectory.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
    return { run_directory: directory };
  }
  const first = await archiveFixture('first', 'skip_intro', true);
  const { run } = await interactiveResult(first.run_directory, { localCosts: true });
  assert.equal(run.label, player.name);
  assert.equal(run.points.at(-1).progress, 50);
  assert.equal(run.points.at(-1).api_equivalent_usd, 0.000175);
  assert.equal(run.points.at(-1).tokens, 102);
  assert.equal(run.tokens, 204);
  assert.deepEqual(run.token_breakdown, [200, 60, 4]);
  assert.equal(run.api_equivalent_usd, 0.00035);
  assert.equal(run.category, 'full-game');
  assert.doesNotMatch(JSON.stringify(await interactiveResult(first.run_directory)), /api_equivalent_usd|input_tokens|token_breakdown|fixture-player/);

  const evidence = path.join(first.run_directory, 'trajectory.jsonl');
  await writeFile(evidence, (await readFile(evidence, 'utf8')).replace('"input_tokens":100', '"input_tokens":101'));
  await assert.rejects(interactiveResult(first.run_directory), /invalid_usage/);
  const second = await archiveFixture('another', 'beginning', false);
  const third = await archiveFixture('third', 'continue', false);
  assert.equal((await interactiveResult(third.run_directory)).version.contract.start, 'Continued save');

  // A verified archive has its own conversation run ID. Only the matching
  // mechanical session and player identity may supply the missing price.
  const archiveDirectory = path.join(temp, 'archives'), archive = path.join(archiveDirectory, 'canonical');
  const registryDirectory = path.join(temp, 'registry');
  await mkdir(archive, { recursive: true });
  await mkdir(registryDirectory);
  const feed = createResultsFeed({ runsDirectory: second.run_directory, archiveDirectory, registryDirectory, localCosts: true });
  const latest = async () => (await feed()).games[0].benchmarks[0].runs[0];
  assert.equal((await latest()).api_equivalent_usd, null);
  const checksum = 'b'.repeat(64);
  for (const [session, agent] of [['different', player], ['another', { ...player, version: '2.0.0' }], ['another', player]]) {
    const bytes = JSON.stringify({ game_id: game, run_id: 'conversation', agent, sessions: ['preflight', session],
      verified_progress: { session_id: session }, trajectory: { sha256: checksum },
      api_cost: { status: 'priced', currency: 'USD', total_api_price_usd: '1.25' } });
    await writeFile(path.join(archive, 'run.json'), bytes);
    await writeFile(path.join(registryDirectory, checksum + '.json'), JSON.stringify({ results_owner: 'scummbench',
      status: 'stopped', archive, trajectory_sha256: checksum, archive_manifest_sha256: digest(bytes) }));
    const enriched = await latest();
    assert.equal(enriched.api_equivalent_usd, session === 'another' && agent === player ? 1.25 : null);
    assert.equal(enriched.points.at(-1).api_equivalent_usd, null);
  }
});

test('automatic launcher deltas follow the session, including restart and final close', async t => {
  const { temp, bench, web } = await fixture(t);
  await mkdir(path.join(temp, 'sky'));
  const player = { name: 'auto', version: '1', commit_id: 'a'.repeat(40), dirty: false };
  const client = new McpClient(process.execPath, [path.join(bench, 'src/cli.js'), 'mcp', '--scummweb', web,
    '--games', temp, '--data-dir', path.join(temp, 'profile')],
  { env: { SCUMMBENCH_RUNS_DIR: path.join(temp, 'runs'), SCUMMBENCH_PLAYER: JSON.stringify(player) } });
  t.after(() => client.close());
  await client.connect();
  let sequence = 0;
  const call = (name, args, calls = []) => client.request('tools/call', { name, arguments: args,
    _meta: { 'scummbench.dev/usage': { provider: 'openai', sequence: ++sequence, calls } } });
  const start = { operation: 'start', game: 'beneath-a-steel-sky' };
  const status = async () => textResult(await call('session', { operation: 'status' })).scummbench;
  const usage = [{ model: 'gpt-6.3-astra', input_tokens: 100, cached_input_tokens: 30, output_tokens: 2, service_tier: 'standard' }];
  const action = { actions: [['mc', 1, 1], ['s']] };
  await call('session', start);
  const first = await status();
  assert.equal((await client.call('benchmark_usage', { batch: 1, run_id: first.run_id, calls: usage })).isError, true);
  await call('act', action, usage);
  const live = () => json(path.join(first.run_directory, 'headless.json'));
  for (let i = 0; i < 50 && !(await live().catch(() => null))?.live; i++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await live()).live, true);
  await call('session', start, usage);
  assert.equal((await status()).run_id, first.run_id);
  await call('session', { ...start, restart: true }, usage);
  const second = await status();
  assert.notEqual(first.run_id, second.run_id);
  const result = async info => (await json(path.join(info.run_directory, 'mcp-run.json'))).model_usage;
  assert.equal((await live()).live, false);
  assert.equal((await live()).run.actions, 2);
  assert.equal((await result(first)).api_equivalent_usd, 0.001956);
  const log = await readFile(path.join(first.run_directory, 'mcp.jsonl'), 'utf8');
  assert.doesNotMatch(log, /scummbench.dev\/usage/);
  await call('act', action);
  await call('session', { operation: 'close' }, usage);
  assert.equal((await result(second)).api_equivalent_usd, 0.000652);
  for (const issue of ['gap', 'duplicate', 'missing', 'invalid']) {
    await call('session', start);
    const info = await status();
    await call('act', action, usage);
    if (issue === 'gap') sequence++;
    if (issue === 'duplicate') sequence--;
    await call('session', { operation: 'close' }, issue === 'missing' ? null : issue === 'invalid' ? [{}] : usage);
    assert.equal((await result(info)).api_equivalent_usd, null, issue);
  }
  const feed = createResultsFeed({ runsDirectory: path.join(temp, 'runs'), registryDirectory: path.join(temp, 'registry'), localCosts: true });
  assert.equal((await feed()).games.length, 0);
});

test('rates use per-call context bands, cache and processing tier', async () => {
  const { createMeter } = await import('../src/meter.js');
  const { openaiPrices } = await import('../src/openai-prices.js');
  const call = { model: 'gpt-6.3-astra', input_tokens: 272000, cached_input_tokens: 2000, output_tokens: 10 };
  const price = changes => createMeter(openaiPrices).add([{ ...call, ...changes }]);
  assert.equal(price({}), 2.1612);
  assert.equal(price({ input_tokens: 272001 }), 4.322216);
  assert.equal(price({ service_tier: 'priority' }), 4.3224);
  assert.equal(price({ service_tier: 'unknown' }), null);
  assert.equal(price({ model: 'unsupported' }), null);
  assert.equal(price({ model: 'gpt-5.4-nano', service_tier: 'priority' }), null);
});

test('paths uses the dashboard engine pin unless an environment override selects another checkout', async t => {
  const { cli, temp, bench, web } = await fixture(t);
  const pin = path.join(temp, 'pinned');
  await cp(path.join(root, 'test/fixtures/backend'), pin, { recursive: true });
  await rm(path.join(pin, 'agent-backbone/src/server.js'));
  await mkdir(path.join(bench, '.local'));
  await writeFile(path.join(bench, '.local/dashboard.json'), JSON.stringify({ scummweb: pin }));
  assert.equal(cli(['paths']).scummweb_checkout, pin);
  assert.equal(cli(['paths'], 0, { SCUMMWEB_DIR: web }).scummweb_checkout, web);
});

async function dashboardFixture(t) {
  const { temp, web, bench } = await fixture(t);
  const player = path.join(temp, 'player');
  const bindings = path.join(player, '.local/usage-scopes');
  const sessions = path.join(temp, 'sessions/2026/01/01');
  await mkdir(bindings, { recursive: true });
  await mkdir(sessions, { recursive: true });
  await mkdir(path.join(bench, '.local'));
  const games = path.join(temp, 'games');
  await mkdir(path.join(games, 'sky'), { recursive: true });
  await writeFile(path.join(bench, '.local/dashboard.json'), JSON.stringify({ playerDir: player, scummweb: web,
    games }));
  await writeFile(path.join(player, '.gitignore'), '/.local/\n');
  const git = (...args) => execFileSync('git', args, { cwd: player, encoding: 'utf8' }).trim();
  git('init', '-q');
  async function commit(version) {
    await writeFile(path.join(player, 'package.json'), JSON.stringify({ name: 'agentscumm', version }));
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', version);
    return git('rev-parse', 'HEAD');
  }
  const first = await commit('1.0.0');
  const scope = randomUUID(), thread = randomUUID();
  await writeFile(path.join(bindings, scope), thread + '\n');
  const rollout = path.join(sessions, 'rollout-date-' + thread + '.jsonl');
  const line = (type, payload) => JSON.stringify({ type, payload }) + '\n';
  const tokens = n => ({ input_tokens: 100*n, cached_input_tokens: 10*n, output_tokens: 5*n, total_tokens: 105*n });
  const usage = n => line('token_usage_record', { thread_id: thread, response_id: 'private-response-' + n,
    turn_id: 't', usage: tokens(1), thread_token_usage: tokens(n) });
  await writeFile(rollout, line('session_meta', { id: thread, model_provider: 'openai' })
    + line('turn_context', { turn_id: 't', model: 'gpt-5.4', prompt: 'private-prompt' }) + usage(1));
  return { temp, bench, player, scope, thread, first, commit, rollout, usage };
}

function dashboardClients(url) {
  const request = (body, id, extra = {}) => fetch(url, { method: 'POST', headers: {
    'content-type': 'application/json', ...(id && { 'mcp-session-id': id }), ...extra }, body: JSON.stringify(body) });
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };
  const initialize = async () => {
    const response = await request(init);
    assert.equal(response.status, 200);
    const id = response.headers.get('mcp-session-id');
    assert.ok(id);
    assert.equal((await response.json()).result.protocolVersion, init.params.protocolVersion);
    let sequence = 10;
    const rpc = async (method, params) => (await (await request({ jsonrpc: '2.0', id: sequence++, method, params }, id)).json()).result;
    const { tools } = await rpc('tools/list');
    assert.deepEqual(tools.map(t => t.name), ['list_games', 'session', 'act', 'observe']);
    const session = tools.find(tool => tool.name === 'session');
    assert.deepEqual(session.inputSchema.properties.operation.enum, ['start', 'status', 'recover', 'close', 'reload', 'resume']);
    assert.equal(session.inputSchema.properties.previous_session_id.type, 'string');
    assert.ok(!('session_id' in session.inputSchema.properties));
    assert.doesNotMatch(session.description, /open_viewer|close_viewer/);
    const call = (name, args) => rpc('tools/call', { name, arguments: args, _meta: { 'scummbench.dev/usage': { calls: ['forged'] } } });
    return { id, call, status: async () => textResult(await call('session', { operation: 'status' })),
      end: () => fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': id } }) };
  };
  return { initialize, init, request };
}

test('headless dashboard MCP isolates clients and preserves the worker and usage across transport loss', async t => {
  const { temp, bench, player, scope, thread, first, commit, rollout, usage } = await dashboardFixture(t);
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['src/cli.js', 'dashboard', '--port', '0'], { cwd: bench,
    env: { PATH: process.env.PATH, HOME: temp, CODEX_HOME: temp, CODEX_THREAD_ID: randomUUID() } });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'close'); } });
  const url = (await once(child.stdout, 'data'))[0].toString().match(/http:\/\/127\.0\.0\.1:\d+\//)[0] + 'mcp';
  const { initialize, init, request } = dashboardClients(url);
  assert.equal((await request(init, null, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await request(init, 'unknown')).status, 404);
  assert.equal((await fetch(url)).status, 405);
  const a = await initialize(), b = await initialize();
  const start = { operation: 'start', game: 'beneath-a-steel-sky', run_id: scope };
  assert.equal((await a.call('session', { ...start, run_id: '../outside' })).isError, true);
  const launched = await a.call('session', start);
  assert.equal(launched.isError, false);
  assert.ok(!('viewerUrl' in textResult(launched)));
  for (const operation of ['open_viewer', 'close_viewer']) {
    const blocked = await a.call('session', { operation, session_id: scope });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /ScummBench dashboard/);
  }
  const invalid = await a.call('session', { ...start, session_id: scope });
  assert.equal(invalid.isError, true);
  assert.doesNotMatch(invalid.content[0].text, /viewerUrl/);
  const current = await a.status();
  assert.equal(current.runtime, 'headless');
  assert.equal(current.viewerOpen, false);
  assert.equal(current.scummbench.spectator, 'dashboard');
  assert.ok(!('viewerUrl' in current));
  assert.equal((await b.call('session', start)).isError, true);
  const message = { jsonrpc: '2.0', id: 'same-action', method: 'tools/call',
    params: { name: 'act', arguments: { actions: [['s'], ['w', 400], ['s']] } } };
  const duplicate = async () => (await (await request(message, a.id)).json()).result;
  const [reply, pending] = await Promise.all([duplicate(), duplicate()]);
  assert.deepEqual(pending, reply);
  assert.deepEqual(await duplicate(), reply);
  message.params.arguments.actions = [['w', 700]];
  assert.equal((await duplicate()).isError, true);
  assert.equal(reply.content[0].text, 'unchanged');
  assert.equal(reply.content[1].type, 'image');
  assert.equal((await a.call('session', { operation: 'load', slot: 1 })).isError, true);
  assert.equal(current.scummbench.agent.commit_id, first);
  assert.equal(current.scummbench.agent.dirty, false);
  assert.equal((await b.status()).scummbench.run_id, null);
  await writeFile(path.join(player, 'package.json'), JSON.stringify({ name: 'agentscumm', version: 'uncommitted' }));
  const rejected = await b.call('session', { ...start, run_id: randomUUID() });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /clean Git checkout/);
  assert.equal((await b.status()).scummbench.run_id, null);
  const second = await commit('1.0.1');
  await writeFile(rollout, usage(2) + usage(2), { flag: 'a' });
  assert.equal((await a.call('act', { actions: [] })).isError, true);
  assert.equal((await a.call('act', { actions: [['w', 10]] })).isError, undefined);
  const reused = textResult(await a.call('session', start));
  assert.equal(reused.sessionId, current.sessionId);
  assert.deepEqual((await a.status()).scummbench, current.scummbench);
  await b.call('session', { ...start, run_id: randomUUID() });
  const other = await b.status();
  assert.notEqual(current.dataDir, other.dataDir);
  assert.equal(other.scummbench.agent.commit_id, second);
  const resume = { operation: 'resume', run_id: scope, previous_session_id: current.sessionId };
  assert.equal((await b.call('session', resume)).isError, true);
  assert.equal((await b.status()).sessionId, other.sessionId);
  await b.call('session', { operation: 'close' });
  const manifest = s => json(path.join(s.scummbench.run_directory, 'mcp-run.json'));
  assert.equal((await manifest(other)).model_usage.api_equivalent_usd, null);
  for (const invalid of [{ ...resume, run_id: randomUUID() }, { ...resume, previous_session_id: other.sessionId },
    { ...resume, previous_session_id: undefined }, { ...resume, restart: true }]) {
    assert.equal((await b.call('session', invalid)).isError, true);
  }
  assert.equal((await a.status()).sessionId, current.sessionId);

  // Lose the response to a submitted batch. The dashboard must finish it
  // once, even though the next client uses a different HTTP session.
  const lost = post(url, { method: 'POST', headers: { 'content-type': 'application/json', 'mcp-session-id': a.id } });
  lost.on('error', () => {});
  lost.end(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'act', arguments: { actions: [['w', 123]] } } }));
  await once(lost, 'finish');
  // A local socket flush doesn't guarantee server acceptance. Drop the unread
  // reply only after this request reaches the gateway.
  const journal = path.join(current.scummbench.run_directory, 'mcp.jsonl');
  for (let i = 0; i < 200 && !(await readFile(journal, 'utf8')).includes('"ms":123'); i++)
    await new Promise(resolve => setTimeout(resolve, 20));
  lost.destroy();
  assert.match(await readFile(journal, 'utf8'), /"ms":123/);
  const recovered = await b.call('session', resume);
  const restored = textResult(recovered);
  assert.deepEqual(restored, { ...current, lastTurn: 3, lastInputTurn: 3, lastAction: 5 });
  assert.equal((await a.end()).status, 404);
  assert.equal((await request(init, a.id)).status, 404);
  const saved = await b.call('session', { operation: 'recover' });
  const screenshot = await b.call('act', { actions: [['s']] });
  assert.deepEqual(textResult(saved), { turn: 3, first: 5, actions: [{ type: 'wait', ms: 123 }],
    states: ['executed'], completed: 1 });
  assert.deepEqual(saved.content.slice(1), screenshot.content);
  assert.equal(Buffer.from(screenshot.content[0].data, 'base64')[0], 4);

  // A host can also explicitly tear down the HTTP transport while the
  // game is still live. The scope stays reserved until close or expiry.
  assert.equal((await b.end()).status, 204);
  assert.equal((await request(init, b.id)).status, 404);
  const c = await initialize();
  assert.equal((await c.call('session', start)).isError, true);
  await writeFile(rollout, usage(3), { flag: 'a' });
  assert.deepEqual(textResult(await c.call('session', resume)), { ...restored, lastTurn: 4, lastAction: 6 });
  assert.deepEqual(await c.call('session', { operation: 'recover', turn: 3 }), saved);
  assert.deepEqual(await c.call('act', { actions: [['s']] }), screenshot);
  await c.call('session', { operation: 'close' });
  assert.equal((await c.call('session', resume)).isError, true);
  const finished = await manifest(current);
  assert.equal(finished.model_usage.input_tokens, 200);
  assert.equal(finished.model_usage.cached_input_tokens, 20);
  assert.equal(finished.model_usage.output_tokens, 10);
  assert.equal(finished.model_usage.api_equivalent_usd, 0.000605);
  assert.equal(finished.usage.submitted_actions, 7);
  assert.equal(finished.usage.decisions, 5);
  assert.equal(finished.usage.gestures, 7);
  assert.equal(finished.reason, 'session_closed');
  const evidence = await readFile(path.join(current.scummbench.run_directory, 'mcp.jsonl'), 'utf8');
  for (const secret of [thread, 'private-response', 'private-prompt', 'forged']) assert.ok(!evidence.includes(secret));
  assert.equal((await c.call('session', { ...start, mode: 'continue' })).isError, true);
  assert.equal((await c.end()).status, 204);
});

test('an expired dashboard worker releases its slot and resumes from disk with the original usage cursor', async t => {
  const { temp, bench, scope, rollout, usage } = await dashboardFixture(t);
  const { dashboardMcp, dashboardOptions } = await import(pathToFileURL(path.join(bench, 'src/dashboard-mcp.js')));
  const original = process.env;
  process.env = { ...original, SCUMMBENCH_RUNS_DIR: path.join(temp, 'runs'), CODEX_HOME: temp };
  t.after(() => { process.env = original; });
  const mcp = dashboardMcp(await dashboardOptions());
  const server = createServer(mcp.handle).listen(0, '127.0.0.1');
  t.after(async () => { server.close(); await mcp.close(); });
  await once(server, 'listening');
  const { initialize } = dashboardClients('http://127.0.0.1:' + server.address().port + '/mcp');
  const a = await initialize(), b = await initialize();
  const start = { operation: 'start', game: 'beneath-a-steel-sky', run_id: scope };
  const current = textResult(await a.call('session', start));
  await writeFile(rollout, usage(2), { flag: 'a' });
  const before = await a.call('act', { actions: [['w', 300], ['s']] });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal((await a.end()).status, 204);
  t.mock.timers.tick(10 * 60_000);
  t.mock.timers.reset();
  await writeFile(rollout, usage(3), { flag: 'a' });
  const restored = textResult(await b.call('session', { operation: 'resume', run_id: scope,
    previous_session_id: current.sessionId }));
  assert.notEqual(restored.serverPid, current.serverPid);
  assert.equal(restored.sessionId, current.sessionId);
  assert.equal(restored.scummbench.run_id, current.scummbench.run_id);
  assert.equal(restored.recovery.restoredThrough, 2);
  assert.deepEqual((await b.call('session', { operation: 'recover' })).content.slice(1), before.content);
  await b.call('session', { operation: 'close' });
  const stopped = await json(path.join(current.scummbench.run_directory, 'mcp-run.json'));
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.model_usage.input_tokens, 200);
  assert.equal(stopped.usage.gestures, 2);
});
