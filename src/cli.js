#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { root, loadTask, json, requireThat } from './contracts.js';
import { backendConfig, loadBackend } from './backend.js';
import { runAttempt, verifyRun } from './runner.js';
import { gameTask } from './full-game.js';
import { aggregate } from './aggregate.js';
import { automaticOutput, gameNames, listAgents, resolveAgent, resolveGame, selectedBackend, SetupError } from './local-run.js';
import { McpClient, textResult } from './process.js';
import { resolveHeadless } from './backbone.js';

const taskFile = path.join(root, 'tasks/queen/hotel-laundry.v1.json');
const help = `ScummBench development runner (Node.js 22+)

  scummbench run --game queen --agent observer
  scummbench headless --games DIR --game TARGET [--game TARGET] --agent NAME|PATH [--scummweb DIR] [--jobs N] [--replay-jobs N] [--turns N] [--out DIR]
  scummbench broadcast --list
  scummbench broadcast --run UUID|DIR --publisher JSON_ARGV
  scummbench dashboard [--port PORT] [--library DIR] [--scummweb DIR]
  scummbench games
  scummbench library --games DIR [--manifest FILE | --index] [--scummweb DIR]
  scummbench agents
  scummbench doctor [--backend PATH]
  scummbench tasks
  scummbench init-config --scummweb /absolute/scummweb --base-url URL --out local/backend.json
  scummbench run --game NAME --agent NAME|PATH [--backend PATH] [--out DIR] [--prices PATH]
  scummbench regrade [--game SLUG] [--run UUID] [--runs DIR] [--apply]
  scummbench replay --run DIR --out FILE.scummreplay
  scummbench verify --run runs/attempt-001
  scummbench aggregate --run runs/attempt-001 --run runs/attempt-002
  scummbench mcp [--games DIR] [--player-dir DIR] [--scummweb DIR] [--data-dir DIR] [--stop-condition JSON]
  scummbench register-archive --archive PATH --source-repo /absolute/source-repo
  scummbench paths

Use scummbench dashboard to view local progress and cost.
Use a game ID or ScummWEB slug. Each run gets a new directory under runs/ by default.
Omit --game for the original short task or select --task PATH.
Output directories must not already exist.
doctor verifies the MCP connection without launching a game. No model API calls
or game assets are bundled. Run an agent inside your approved credential route.
All v1 results are development-only, with no enforced OS/network sandbox.
`;

// Query the pinned server before allocating a run or starting a game.
async function inspectBackend(config, provenance) {
  const client = new McpClient(process.execPath, [path.join(config.scummweb_dir, 'agent-backbone/src/server.js'), '--no-viewer'],
    { cwd: config.scummweb_dir, env: { SCUMMBENCH_MANAGED: '1' } });
  try {
    const handshake = await client.connect();
    const status = textResult(await client.call('status'));
    requireThat(status.sourceRevision?.repository === 'scummweb'
      && status.sourceRevision.commit_id === config.scummweb_revision && status.sourceRevision.dirty === false,
      'MCP source revision mismatch');
    const tools = (await client.request('tools/list')).tools;
    const catalog = tools.some(tool => tool.name === 'list_games') ? textResult(await client.call('list_games', {})) : null;
    const launchable_games = catalog?.games.filter(game => game.launchable !== false).map(game => game.slug) ?? null;
    return { launchable_games, connection: 'verified', launches_game: false, handshake, source_revision: status.sourceRevision, provenance,
      official_eligible: false, live_game_evaluation: 'not tested by doctor' };
  } finally { await client.close(); }
}

async function main() {
  if (process.argv[2] === 'broadcast') {
    const { broadcastCommand } = await import('./broadcast.js');
    return broadcastCommand(process.argv.slice(3));
  }
  if (process.argv[2] === 'regrade') {
    const { regradeCommand } = await import('./regrade.js');
    return regradeCommand(process.argv.slice(3));
  }
  if (process.argv[2] === 'headless') {
    const { headlessCommand } = await import('./headless.js');
    return headlessCommand(process.argv.slice(3));
  }
  if (process.argv[2] === 'mcp') {
    const args = process.argv.slice(3);
    const { prepareGateway } = await import('./gateway.js');
    const { playerDir } = await prepareGateway(args);
    const { supervise } = await import('./mcp-runtime.js');
    await supervise(args, { playerDir });
    return;
  }
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    games: { type: 'string' }, manifest: { type: 'string' }, index: { type: 'boolean' },
    game: { type: 'string' }, prices: { type: 'string' },
    backend: { type: 'string' }, agent: { type: 'string' }, task: { type: 'string' }, out: { type: 'string' },
    scummweb: { type: 'string' }, 'base-url': { type: 'string' }, run: { type: 'string', multiple: true },
    port: { type: 'string' }, library: { type: 'string' }, help: { type: 'boolean' }, version: { type: 'boolean' },
  } });
  const [command] = positionals;
  requireThat(positionals.length <= 1, 'Unexpected positional arguments');
  if (values.version) {
    requireThat(!command && Object.keys(values).length === 1, '--version takes no other options');
    process.stdout.write(`scummbench ${(await json(path.join(root, 'package.json'))).version}\n`);
    return;
  }
  if (values.help || !command) { process.stdout.write(help); return; }
  const allowed = {
    library: ['games', 'manifest', 'index', 'scummweb'], games: ['backend'], agents: [], dashboard: ['port', 'library', 'scummweb'], tasks: [], paths: [], 'init-config': ['scummweb', 'base-url', 'out'], doctor: ['backend'],
    run: ['backend', 'agent', 'task', 'game', 'prices', 'out'], replay: ['run', 'out'], verify: ['run'], aggregate: ['run'],
  };
  requireThat(Object.hasOwn(allowed, command), 'Unknown command');
  requireThat(Object.keys(values).every(key => allowed[command].includes(key)), 'Unexpected command option');
  let result;
  if (command === 'dashboard') {
    const { startDashboard } = await import('./dashboard.js');
    const { dashboardMcp, dashboardOptions } = await import('./dashboard-mcp.js');
    const port = Number(values.port ?? 47833);
    requireThat(Number.isInteger(port) && port >= 0 && port <= 65535, 'Invalid dashboard port');
    const options = await dashboardOptions(values);
    // Replay rendering runs in this process and reads the operator environment.
    if (values.library) process.env.SCUMMBENCH_LIBRARY = options.archives;
    if (values.scummweb) process.env.SCUMMWEB_DIR = options.scummweb;
    const mcp = dashboardMcp(options);
    const server = startDashboard({ port, mcp });
    const stop = () => { server.close(); void mcp.close(); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    return;
  }
  if (command === 'library') {
    const { libraryCommand } = await import('./local-library.js');
    result = await libraryCommand(values);
  } else if (command === 'agents') {
    result = await listAgents();
  } else if (command === 'paths') {
    result = { repository: root, benchmarks: path.join(root, 'BENCHMARKS.md'), interactive_runs: path.join(root, 'runs/interactive') };
    result.agents = path.join(root, 'local/agents');
    result.scummweb_checkout = await resolveHeadless().then(backbone => backbone.directory, () => null);
  } else if (command === 'tasks') {
    const files = (await readdir(path.join(root, 'tasks/queen'))).filter(file => file.endsWith('.json')).sort();
    result = await Promise.all(files.map(async file => {
      const { task, sha256 } = await loadTask(path.join(root, 'tasks/queen', file));
      return { id: task.id, status: task.status, objective: task.objective, task_sha256: sha256 };
    }));
  } else if (command === 'init-config') {
    requireThat(values.scummweb && values['base-url'] && values.out, 'scummweb, base-url, and out are required');
    const config = await backendConfig(path.resolve(values.scummweb), values['base-url']);
    // Validate before writing. Parent directories are operator-selected; never
    // create a credential or secret binding implicitly.
    const url = new URL(config.base_url);
    requireThat(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash, 'Invalid base URL');
    await writeFile(values.out, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    result = { written: path.resolve(values.out), runtime_and_asset_pins: 'unknown; declaration is not deployed verification' };
  } else if (['doctor', 'games', 'run'].includes(command)) {
    const full = values.game !== undefined;
    if (full && values.task !== undefined) throw new SetupError('Choose --game or --task.');
    if (!full && values.prices !== undefined) throw new SetupError('--prices requires --game.');
    const agent = command === 'run' ? await resolveAgent(values.agent, values.prices, full) : undefined;
    const file = await selectedBackend(values.backend);
    const { config, provenance } = await loadBackend(file).catch(() => {
      throw new SetupError(file === undefined
        ? 'ScummWEB unavailable. Install its backbone in a clean sibling checkout or set SCUMMWEB_DIR.'
        : 'Cannot load the selected ScummWEB configuration. Check the clean checkout, pinned revision and asset paths.');
    });
    if (command === 'doctor' || command === 'games' || full) {
      result = await inspectBackend(config, provenance);
      if (command === 'games') result = gameNames(result.launchable_games) ?? [];
    }
    if (command === 'run') {
      const loadedTask = full ? gameTask(resolveGame(values.game, result.launchable_games)) : await loadTask(values.task ?? taskFile);
      const output = values.out ?? await automaticOutput(loadedTask.task.game, agent.name);
      const attempt = await runAttempt({ loadedTask, backendConfig: config, provenance,
        agentConfig: agent.agentConfig, prices: agent.prices, output });
      result = { directory: attempt.directory, ...attempt.result };
      if (result.status !== 'success') process.exitCode = result.status === 'infrastructure_error' ? 2 : 1;
    }
  } else if (command === 'replay') {
    if (values.run?.length !== 1 || !values.out?.endsWith('.scummreplay')) {
      throw new SetupError('Use replay --run DIR --out FILE.scummreplay');
    }
    const { exportReplay } = await import('./replay.js');
    try { result = await exportReplay(path.resolve(values.run[0]), path.resolve(values.out)); }
    catch (error) {
      throw new SetupError(error.code === 'EEXIST' ? 'Choose a new replay filename.'
        : 'Replay export failed. Check the recording, available frames, output directory and FFmpeg installation.');
    }
  } else if (command === 'verify') {
    requireThat(values.run?.length === 1, 'verify requires one run');
    result = await verifyRun(path.resolve(values.run[0]));
  } else result = await aggregate((values.run ?? []).map(directory => path.resolve(directory)));
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main().catch(error => {
  // Do not echo child errors, configuration values, URLs, or command arguments.
  process.stderr.write(error instanceof SetupError ? error.message + '\n'
    : 'ScummBench command failed. Check the command options, clean pinned checkout, and private run artifacts. Use --help for usage.\n');
  process.exitCode = 2;
});
