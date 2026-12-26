import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import targets from './headless-targets.json' with { type: 'json' };
import { resolveHeadless } from './backbone.js';
import { SetupError } from './local-run.js';

export const localTarget = /^local-[a-f0-9]{64}$/;
const library = directory => import(pathToFileURL(path.join(directory, 'agent-backbone/src/headless-library.js')));

export function displayGame(run) {
  return localTarget.test(run.game) && typeof run.slug === 'string' && /^[a-z0-9-]{1,100}$/.test(run.slug)
    ? run.slug : Object.hasOwn(targets, run.game) ? targets[run.game] : run.game.toLowerCase().replaceAll('_', '-');
}

export async function installedGames(directory, games, archives = games) {
  const entries = await readdir(games, { withFileTypes: true }).catch(error => {
    if (archives !== games && error.code === 'ENOENT') return [];
    throw error;
  });
  const installed = new Map(entries.filter(entry => entry.isDirectory() && Object.hasOwn(targets, entry.name))
    .map(({ name }) => [targets[name], name]));
  if (archives === games && !entries.some(entry => ['.scummbench-library.json', 'scummweb-library.json'].includes(entry.name) && entry.isFile())) return installed;
  const { listLibrary } = await library(directory);
  const editions = await listLibrary(archives).catch(error => {
    // An unplugged archive drive must not hide installed bundled games.
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const counts = new Map();
  for (const { slug } of editions) counts.set(slug, (counts.get(slug) ?? 0) + 1);
  for (const { slug, target } of editions) {
    if (!localTarget.test(target)) throw Error('Invalid library target');
    // Keep distinct copies selectable without shadowing a bundled edition.
    const id = slug && /^[a-z0-9-]{1,100}$/.test(slug) ? slug : null;
    const key = !id ? target : counts.get(id) === 1 && !installed.has(id) ? id
      : id.slice(0, 83) + '-' + target.slice(6, 22);
    if (installed.has(key)) throw Error('Ambiguous game edition');
    installed.set(key, target);
  }
  return installed;
}

export async function libraryCommand(values) {
  if (!values.games || (values.index && values.manifest !== undefined))
    throw new SetupError('Use library --games DIR with either --index or --manifest FILE, or neither to list.');
  const games = path.resolve(values.games);
  const { directory } = await resolveHeadless(values.scummweb);
  let indexed;
  if (values.index || values.manifest !== undefined) {
    const module = await library(directory).catch(() => {
      throw new SetupError('Select a ScummWEB checkout with local archive support and its dependencies installed.');
    });
    indexed = await module.indexLibrary(games, values.manifest).catch(() => {
      throw new SetupError('Cannot index this folder. Check the selection file, folder permissions and existing index.');
    });
  }
  const installed = await installedGames(directory, games);
  return { ...indexed, games: [...installed].map(([slug, target]) => ({ slug, target })) };
}
