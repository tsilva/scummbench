import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { json, root } from './contracts.js';
import { scummvmGameId } from './game-ids.js';
import { validateAgent } from './runner.js';
import { validatePrices } from './meter.js';

// Only fixed, safe diagnostics reach stderr. Never echo file contents or child errors.
export class SetupError extends Error {}

const local = path.join(root, 'local');
const agents = path.join(local, 'agents');
const validName = name => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name);

async function exists(file) {
  try { await lstat(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export function gameNames(slugs) {
  return slugs?.map(slug => ({ name: scummvmGameId(slug) ?? slug, slug }));
}

export function resolveGame(input, slugs) {
  const name = input.trim().toLowerCase().replace(/\s+/g, '-');
  if (slugs == null) throw new SetupError('ScummWEB does not provide a game catalog. Check the backbone version with scummbench doctor.');
  const matches = gameNames(slugs).filter(game => game.name === name || game.slug === name);
  if (matches.length !== 1) throw new SetupError('Game unavailable or ambiguous. Run scummbench games for launchable names.');
  return matches[0].slug;
}

// A bare name never authorizes executing an arbitrary program from PATH or cwd.
async function namedAgents() {
  const entries = new Map([['observer', path.join(root, 'examples/observe-agent.json')]]);
  if (!await exists(agents)) return entries;
  for (const entry of await readdir(agents, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(agents, entry.name);
    const name = entry.name.replace(/\.json$/, '');
    if (!validName(name) || name === 'observer') continue;
    if (name === entry.name) {
      try { await access(file, constants.X_OK); } catch { continue; }
    }
    entries.set(name, entries.has(name) ? null : file);
  }
  return entries;
}

export async function listAgents() {
  const names = [...(await namedAgents()).entries()].filter(([, file]) => file).map(([name]) => name);
  return names.sort();
}

export async function resolveAgent(input, priceFile, fullGame) {
  if (!input) throw new SetupError('Choose an agent with --agent NAME. Run scummbench agents to list names.');
  const named = !input.endsWith('.json') && !/[\\/]/.test(input);
  let file = input;
  if (named) {
    file = (await namedAgents()).get(input);
    if (file === null) throw new SetupError('Two local agents share that name. Keep one executable or one JSON profile.');
    if (!file) throw new SetupError('Unknown agent. Run scummbench agents or add a profile under local/agents/.');
  }
  let agentConfig;
  try {
    agentConfig = named && !file.endsWith('.json') ? { command: file, args: [], label: input } : validateAgent(await json(file));
    if (named) agentConfig.cwd ??= root;
  } catch { throw new SetupError('Invalid agent configuration. Check the command, arguments, working directory and label.'); }
  const prices = fullGame ? await playerPrices(named && input !== 'observer' ? input : undefined, priceFile) : null;
  return { agentConfig, prices, name: named ? input : undefined };
}

export async function playerPrices(name, priceFile) {
  if (priceFile === undefined && name && validName(name)) {
    const rates = path.join(agents, name + '.prices.json');
    if (await exists(rates)) priceFile = rates;
  }
  let prices = null;
  if (priceFile !== undefined) {
    try {
      prices = await json(priceFile);
      if (prices === null) throw new Error();
      validatePrices(prices);
    } catch { throw new SetupError('Invalid price sheet. Check the date and USD rates per million tokens.'); }
  }
  return prices;
}

export async function automaticOutput(game, agent) {
  const directory = path.resolve(process.env.SCUMMBENCH_RUNS_DIR ?? path.join(root, 'runs'));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replaceAll(':', '-');
  return path.join(directory, [scummvmGameId(game) ?? game, agent, stamp, randomUUID()].filter(Boolean).join('-'));
}

export async function selectedBackend(explicit) {
  if (explicit !== undefined || process.env.SCUMMWEB_DIR !== undefined) return explicit;
  for (const name of ['full-game.json', 'backend.json']) {
    const file = path.join(local, name);
    if (await exists(file)) return file;
  }
  // With no saved selection, loadBackend pins the sibling's current clean HEAD.
  return undefined;
}
