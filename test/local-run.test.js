import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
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

test('ordinary MCP starts create independent benchmark sessions with no agent flag or claim', async t => {
  const { temp, bench, agents, web } = await fixture(t);
  const player = { name: 'fixture-player', version: '1.0.0', commit_id: 'a'.repeat(40), dirty: false };
  await writeFile(path.join(agents, player.name + '.prices.json'), JSON.stringify({ date: '2026-01-01',
    usd_per_million: { fixture: { input: 2, cached_input: 0.5, output: 10 } } }));
  const store = path.join(temp, 'runs');
  const client = new McpClient(process.execPath, [path.join(bench, 'src/cli.js'), 'mcp', '--scummweb', web,
    '--', '--base-url', 'http://scummweb.invalid', '--data-dir', path.join(temp, 'profile')],
  { env: { SCUMMBENCH_RUNS_DIR: store, SCUMMBENCH_PLAYER: JSON.stringify(player) } });
  t.after(() => client.close());
  await client.connect();
  const status = async () => textResult(await client.call('status')).scummbench;
  const catalog = (await client.request('tools/list')).tools;
  assert.ok(catalog.find(tool => tool.name === 'session').inputSchema.properties.operation.enum.includes('open_viewer'));
  const tools = catalog.map(tool => tool.name);
  assert.ok(!tools.includes('benchmark') && tools.includes('benchmark_usage'));
  assert.equal((await status()).run_id, null);
  const game = 'flight-of-the-amazon-queen';
  const start = { operation: 'start', game };
  await Promise.all([client.call('session', start), client.call('session', start)]);
  const first = await status();
  assert.equal(first.mediated, true);
  assert.equal(textResult(await client.call('status')).viewerOpen, true);
  assert.equal(first.agent.label, player.name);
  assert.deepEqual(await readdir(store), [first.run_id]);
  const usage = { batch: 1, run_id: first.run_id, calls: [{ model: 'fixture', input_tokens: 100, cached_input_tokens: 30, output_tokens: 2 }] };
  assert.equal(textResult(await client.call('benchmark_usage', usage)).accepted, 1);
  assert.equal((await client.call('benchmark_usage', usage)).isError, true);
  await client.call('act', { actions: [{ type: 'click', x: 1, y: 1 }] });
  await client.call('session', start);
  assert.equal((await status()).run_id, first.run_id);
  await client.call('benchmark_usage', { ...usage, batch: 2 });
  await client.call('session', { operation: 'close' });
  assert.equal((await status()).run_id, null);
  const { run } = await interactiveResult(first.run_directory, { localCosts: true });
  assert.equal(run.label, player.name);
  assert.equal(run.points.at(-1).progress, 50);
  assert.equal(run.points.at(-1).api_equivalent_usd, 0.000175);
  assert.equal(run.api_equivalent_usd, 0.00035);
  assert.equal(run.category, 'full-game');
  assert.doesNotMatch(JSON.stringify(await interactiveResult(first.run_directory)), /api_equivalent_usd|input_tokens|fixture-player/);

  await client.call('session', { ...start, run_id: 'another', mode: 'beginning' });
  const second = await status();
  assert.notEqual(second.run_id, first.run_id);
  assert.equal((await client.call('benchmark_usage', usage)).isError, true);
  await client.call('session', { ...start, mode: 'continue', run_id: 'third', restart: true });
  const third = await status();
  assert.notEqual(third.run_id, second.run_id);
  await client.call('session', { operation: 'close' });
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
  const player = { name: 'auto', version: '1', commit_id: 'a'.repeat(40), dirty: false };
  const client = new McpClient(process.execPath, [path.join(bench, 'src/cli.js'), 'mcp', '--scummweb', web,
    '--', '--base-url', 'http://scummweb.invalid', '--data-dir', path.join(temp, 'profile')],
  { env: { SCUMMBENCH_RUNS_DIR: path.join(temp, 'runs'), SCUMMBENCH_PLAYER: JSON.stringify(player) } });
  t.after(() => client.close());
  await client.connect();
  let sequence = 0;
  const call = (name, args, calls = []) => client.request('tools/call', { name, arguments: args,
    _meta: { 'scummbench.dev/usage': { provider: 'openai', sequence: ++sequence, calls } } });
  const start = { operation: 'start', game: 'flight-of-the-amazon-queen' };
  const status = async () => textResult(await call('status', {})).scummbench;
  const usage = [{ model: 'gpt-6.3-astra', input_tokens: 100, cached_input_tokens: 30, output_tokens: 2, service_tier: 'standard' }];
  const action = { actions: [{ type: 'click', x: 1, y: 1 }] };
  await call('session', start);
  const first = await status();
  assert.equal((await client.call('benchmark_usage', { batch: 1, run_id: first.run_id, calls: usage })).isError, true);
  await call('act', action, usage);
  // Keep the following decision in a separate millisecond from the native sample.
  await new Promise(resolve => setTimeout(resolve, 5));
  await call('session', start, usage);
  assert.equal((await status()).run_id, first.run_id);
  await call('session', { ...start, restart: true, run_id: 'restarted' }, usage);
  const second = await status();
  assert.notEqual(first.run_id, second.run_id);
  const result = async info => (await interactiveResult(info.run_directory, { localCosts: true })).run;
  const run = await result(first);
  assert.equal(run.points.at(-1).api_equivalent_usd, 0.000652);
  assert.equal(run.api_equivalent_usd, 0.001956);
  assert.doesNotMatch(JSON.stringify(await interactiveResult(first.run_directory)), /api_equivalent_usd|input_tokens/);
  const log = await readFile(path.join(first.run_directory, 'trajectory.jsonl'), 'utf8');
  assert.doesNotMatch(log, /scummbench.dev\/usage/);
  await call('act', action);
  await call('session', { operation: 'close' }, usage);
  assert.equal((await result(second)).api_equivalent_usd, 0.000652);
  for (const issue of ['gap', 'duplicate', 'missing', 'invalid']) {
    await call('session', { ...start, run_id: issue });
    const info = await status();
    await call('act', action, usage);
    if (issue === 'gap') sequence++;
    if (issue === 'duplicate') sequence--;
    await call('session', { operation: 'close' }, issue === 'missing' ? null : issue === 'invalid' ? [{}] : usage);
    assert.equal((await result(info)).api_equivalent_usd, null, issue);
  }
  await writeFile(path.join(first.run_directory, 'trajectory.jsonl'), log.replace('"input_tokens":100', '"input_tokens":101'));
  await assert.rejects(result(first), /invalid_usage/);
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

test('local dashboard tracks the same MCP session during play and verifies it on close', async t => {
  const { temp, bench, web } = await fixture(t);
  const runsDirectory = path.join(temp, 'runs'), registryDirectory = path.join(temp, 'registry');
  const player = { name: 'live-player', version: '1', commit_id: 'a'.repeat(40), dirty: false };
  const client = new McpClient(process.execPath, [path.join(bench, 'src/cli.js'), 'mcp', '--scummweb', web,
    '--', '--base-url', 'http://scummweb.invalid', '--data-dir', path.join(temp, 'profile')],
  { env: { SCUMMBENCH_RUNS_DIR: runsDirectory, SCUMMBENCH_PLAYER: JSON.stringify(player) } });
  t.after(() => client.close());
  await client.connect();
  const local = createResultsFeed({ runsDirectory, registryDirectory, localCosts: true });
  const external = createResultsFeed({ runsDirectory, registryDirectory });
  const waitFor = async predicate => {
    for (let i = 0; i < 100; i++) {
      const current = await local();
      const version = current.games[0]?.benchmarks[0], row = version?.runs[0];
      if (row && predicate(row)) {
        assert.doesNotMatch(JSON.stringify(current), /trajectory|session_id|input_tokens|runtime\/|native_progress_source|usd_per_million/);
        return { row, version: version.id, revision: current.revision };
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('Timed out waiting for live update');
  };
  let sequence = 0;
  const call = (name, args, calls = []) => client.request('tools/call', { name, arguments: args,
    _meta: { 'scummbench.dev/usage': { provider: 'openai', sequence: ++sequence, calls } } });
  await call('session', { operation: 'start', game: 'flight-of-the-amazon-queen' });
  const info = textResult(await call('status', {})).scummbench;
  const first = await waitFor(r => r.points.at(-1)?.progress === 0);
  assert.equal(first.row.id, info.run_id);
  assert.equal(first.row.outcome, 'in_progress');
  assert.equal(first.row.api_equivalent_usd, null);
  assert.ok(first.row.live);
  assert.equal(first.row.finished_at, undefined);
  const file = path.join(info.run_directory, 'live.json');
  await utimes(file, 1, 1);
  assert.equal((await local()).games.length, 0);
  const calls = [{ model: 'gpt-6.3-astra', input_tokens: 100, cached_input_tokens: 30, output_tokens: 2 }];
  await call('act', { actions: [{ type: 'click', x: 1, y: 1 }] }, calls);
  const next = await waitFor(r => r.points.at(-1)?.progress === 50);
  assert.equal(next.version, first.version);
  assert.notEqual(next.revision, first.revision);
  assert.equal(next.row.api_equivalent_usd, 0.000652);
  assert.equal(next.row.actions, 1);
  await call('observe', {}, calls);
  const later = await waitFor(r => r.api_equivalent_usd === 0.001304);
  assert.deepEqual(later.row.points, next.row.points);
  assert.equal((await external()).games.length, 0);
  await call('session', { operation: 'close' }, calls);
  const final = await waitFor(r => !r.live);
  assert.equal(final.row.id, first.row.id);
  assert.equal(final.version, first.version);
  assert.equal(final.row.outcome, 'stopped');
  assert.deepEqual(final.row.points, later.row.points);
  assert.equal(final.row.api_equivalent_usd, 0.001956);
  assert.equal((await local()).games[0].benchmarks[0].runs.length, 1);
  assert.doesNotMatch(JSON.stringify(await external()), /live-player|api_equivalent_usd/);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('dashboard MCP isolates HTTP clients, pins player per run and meters only the bound rollout', async t => {
  const { temp, web, bench } = await fixture(t);
  const { randomUUID } = await import('node:crypto');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const player = path.join(temp, 'player');
  const bindings = path.join(player, '.local/usage-scopes');
  const sessions = path.join(temp, 'sessions/2026/01/01');
  await mkdir(bindings, { recursive: true });
  await mkdir(sessions, { recursive: true });
  await mkdir(path.join(bench, '.local'));
  await writeFile(path.join(bench, '.local/dashboard.json'), JSON.stringify({ playerDir: player, scummweb: web,
    baseUrl: 'http://scummweb.invalid' }));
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
  const child = spawn(process.execPath, ['src/cli.js', 'dashboard', '--port', '0'], { cwd: bench,
    env: { PATH: process.env.PATH, HOME: temp, CODEX_HOME: temp, CODEX_THREAD_ID: randomUUID() } });
  t.after(async () => { if (child.exitCode === null) { child.kill(); await once(child, 'close'); } });
  const url = (await once(child.stdout, 'data'))[0].toString().match(/http:\/\/127\.0\.0\.1:\d+\//)[0] + 'mcp';
  const request = (body, id, extra = {}) => fetch(url, { method: 'POST', headers: {
    'content-type': 'application/json', ...(id && { 'mcp-session-id': id }), ...extra }, body: JSON.stringify(body) });
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };
  assert.equal((await request(init, null, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await request(init, 'unknown')).status, 404);
  assert.equal((await fetch(url)).status, 405);
  const initialize = async () => {
    const response = await request(init);
    assert.equal(response.status, 200);
    const id = response.headers.get('mcp-session-id');
    assert.ok(id);
    assert.equal((await response.json()).result.protocolVersion, init.params.protocolVersion);
    const rpc = async (method, params) => (await (await request({ jsonrpc: '2.0', id: 2, method, params }, id)).json()).result;
    const session = (await rpc('tools/list')).tools.find(tool => tool.name === 'session');
    assert.deepEqual(session.inputSchema.properties.operation.enum, ['start', 'close']);
    assert.ok(!('session_id' in session.inputSchema.properties));
    assert.doesNotMatch(session.description, /open_viewer|close_viewer/);
    const call = (name, args) => rpc('tools/call', { name, arguments: args, _meta: { 'scummbench.dev/usage': { calls: ['forged'] } } });
    return { id, call, status: async () => textResult(await call('status')),
      end: () => fetch(url, { method: 'DELETE', headers: { 'mcp-session-id': id } }) };
  };
  const a = await initialize(), b = await initialize();
  const start = { operation: 'start', game: 'flight-of-the-amazon-queen', run_id: scope };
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
  assert.equal(current.viewerOpen, false);
  assert.equal(current.scummbench.spectator, 'dashboard');
  assert.ok(!('viewerUrl' in current));
  const frame = new URL('/api/live/' + current.scummbench.run_id + '/frame', url);
  let response;
  for (let attempt = 0; attempt < 30; attempt++) {
    await (await fetch(new URL('/api/results', url))).json();
    response = await fetch(frame);
    if (response.ok) break;
    await response.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [255, 216, 1, 255, 217]);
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
  await a.call('act', { actions: [] });
  await a.call('session', start);
  assert.deepEqual((await a.status()).scummbench, current.scummbench);
  await b.call('session', { ...start, run_id: randomUUID() });
  const other = await b.status();
  assert.notEqual(current.dataDir, other.dataDir);
  assert.equal(other.scummbench.agent.commit_id, second);
  await b.call('session', { operation: 'close' });
  const manifest = s => json(path.join(s.scummbench.run_directory, 'run.json'));
  assert.equal((await manifest(other)).model_usage.api_equivalent_usd, null);
  await a.call('session', { operation: 'close' });
  const finished = await manifest(current);
  assert.equal(finished.model_usage.input_tokens, 100);
  assert.equal(finished.model_usage.cached_input_tokens, 10);
  assert.equal(finished.model_usage.output_tokens, 5);
  assert.equal(finished.model_usage.api_equivalent_usd, 0.0003025);
  const evidence = await readFile(path.join(current.scummbench.run_directory, 'trajectory.jsonl'), 'utf8');
  for (const secret of [thread, 'private-response', 'private-prompt', 'forged']) assert.ok(!evidence.includes(secret));
  assert.equal((await a.end()).status, 204);
  assert.equal((await request(init, a.id)).status, 404);
  await b.call('session', { ...start, mode: 'continue' });
  const resumed = await b.status();
  assert.equal(resumed.viewerOpen, false);
  assert.equal(resumed.scummbench.spectator, 'dashboard');
  assert.equal(resumed.dataDir, current.dataDir);
  assert.equal(resumed.scummbench.agent.version, '1.0.1');
  await b.end();
  assert.equal((await manifest(resumed)).model_usage.api_equivalent_usd, null);
});
