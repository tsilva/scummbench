import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { headlessBackend } from '../src/headless-mcp.js';
import { headlessRows } from '../src/headless-library.js';
import { installedGames } from '../src/local-library.js';

test('local MCP discovery preserves demo and full routes, with distinct copies and no local paths', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bench-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const games = path.join(directory, 'games');
  const src = path.join(directory, 'agent-backbone/src');
  await mkdir(src, { recursive: true });
  await mkdir(path.join(games, 'monkey-demo'), { recursive: true });
  await writeFile(path.join(src, 'headless.js'), 'export function inputProfile() {} export function planGestures() {}');
  const full = 'the-secret-of-monkey-island', demo = full + '-demo';
  const edition = { slug: full, target: 'local-' + 'a'.repeat(64), path: 'private.zip' };
  const duplicate = { slug: full, target: 'local-' + 'b'.repeat(64) };
  const file = path.join(games, '.scummbench-library.json');
  assert.deepEqual([...await installedGames(directory, games)], [[demo, 'monkey-demo']]);
  await writeFile(path.join(src, 'headless-library.js'), `
    import { readFile } from 'node:fs/promises';
    export async function listLibrary(root) { return JSON.parse(await readFile(root + '/.scummbench-library.json')); }`);
  await writeFile(file, JSON.stringify([edition]));
  const backend = await headlessBackend({ directory, games });
  const result = await backend.call('list_games', {});
  assert.deepEqual(JSON.parse(result.content[0].text).games, [full, demo].map(slug => ({ slug, launchable: true })));
  await writeFile(file, JSON.stringify([edition, duplicate]));
  const refreshed = await backend.call('list_games', {});
  assert.equal(JSON.parse(refreshed.content[0].text).games.length, 3);
  const copies = await installedGames(directory, games);
  assert.equal(copies.size, 3);
  assert.equal(copies.has(full), false);
  assert.equal(copies.get(full + '-' + 'b'.repeat(16)), duplicate.target);
  const bundled = path.join(directory, 'bundled');
  await mkdir(path.join(bundled, 'sky'), { recursive: true });
  const combined = await installedGames(directory, bundled, games);
  assert.equal(combined.get('beneath-a-steel-sky'), 'sky');
  assert.equal(combined.size, 3);
  assert.equal((await installedGames(directory, bundled, path.join(directory, 'offline'))).size, 1);
  const run = { id: randomUUID(), game: edition.target, slug: full, directory: '001', started: new Date().toISOString() };
  const metadata = { schema_version: 1, mode: 'headless-development', run };
  for (const live of [true, false]) {
    await writeFile(path.join(directory, 'headless.json'), JSON.stringify({ ...metadata, live }));
    const [row] = await headlessRows(directory, false);
    assert.equal(row.game, full);
    if (!live) assert.equal(row.target, edition.target);
  }
});

test('the hosted collection accepts only known IDs from the designated ScummWEB frame', async () => {
  const { sharedCatalog } = await import('../web/library-query.js');
  const frame = {}, catalog = new Map([['game', {}]]);
  const message = { source: frame, origin: 'https://scummweb.tsilva.eu',
    data: { type: 'scummweb:library-v1', ids: ['game', 'game', 'private.zip', 'unlisted'] } };
  assert.deepEqual([...sharedCatalog(message, frame, catalog)], ['game']);
  assert.equal(sharedCatalog(message, {}, catalog), undefined);
  assert.equal(sharedCatalog({ ...message, origin: 'https://other.invalid' }, frame, catalog), undefined);
  assert.equal(sharedCatalog({ ...message, data: { ...message.data, ids: [{}] } }, frame, catalog), undefined);
  assert.equal(sharedCatalog({ ...message, data: { ...message.data, ids: null } }, frame, catalog), null);
});

test('the loopback library is readable only on the local dashboard and cannot mutate the selection', async t => {
  const { startDashboard } = await import('../src/dashboard.js');
  const { once } = await import('node:events');
  const server = startDashboard({ mcp: { library: async () => ['game'] } });
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/library';
  assert.equal((await fetch(url)).status, 403);
  const headers = { 'Sec-Fetch-Site': 'same-origin' };
  assert.equal((await fetch(url, { headers: { ...headers, origin: 'https://scummweb.tsilva.eu' } })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers })).status, 405);
  const response = await fetch(url, { headers });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), ['game']);
});
