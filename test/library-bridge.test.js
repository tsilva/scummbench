import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startDashboard } from '../src/dashboard.js';
import { libraryBridge } from '../src/library-bridge.js';

const site = 'https://scummweb.tsilva.eu';
const selection = { format: 'scummweb-selection-v1', fingerprints: ['c'.repeat(64)] };
const empty = { ...selection, fingerprints: [] };
const key = 'b'.repeat(64);
const auth = { authorization: 'Bearer ' + key };

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bench-bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archives = path.join(dir, 'games');
  const state = path.join(dir, 'state');
  const file = path.join(archives, 'scummweb-library.json');
  await mkdir(archives);
  async function start(directory = archives) {
    const server = startDashboard({ mcp: { bridge: libraryBridge(directory, state) } });
    t.after(() => server.close());
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const post = (name, data, headers = {}) => fetch(base + '/api/library/' + name, {
      method: 'POST', headers: { origin: site, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(data),
    });
    const local = { origin: base, 'sec-fetch-site': 'same-origin' };
    const pair = async () => {
      const { code } = await (await post('pair', {}, local)).json();
      assert.equal(Number(code.split('-')[0]), server.address().port);
      return { ...auth, 'x-scummbench-pair': code.split('-')[1] };
    };
    return { base, post, pair, local, server };
  }
  return { dir, file, state, start, read: async () => JSON.parse(await readFile(file, 'utf8')), ...await start() };
}

test('only the exact ScummWEB origin can preflight sync, never local controls, inventory or MCP', async t => {
  const { base, post, local } = await setup(t);
  const headers = { origin: site, 'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Private-Network': 'true' };
  const options = (route, origin = site) => fetch(base + route, { method: 'OPTIONS', headers: { ...headers, origin } });
  const cors = await options('/api/library/sync');
  assert.equal(cors.status, 204);
  assert.equal(cors.headers.get('access-control-allow-origin'), site);
  assert.equal(cors.headers.get('access-control-allow-private-network'), 'true');
  assert.match(cors.headers.get('access-control-allow-headers'), /authorization/);
  assert.equal(cors.headers.get('access-control-allow-credentials'), null);
  for (const route of ['/api/library', '/api/library/pair', '/api/library/revoke', '/mcp', '/api/results']) {
    assert.equal((await options(route)).status, 403);
  }
  assert.equal((await options('/api/library/sync', site + '.invalid')).status, 403);
  assert.equal((await post('pair', {})).status, 403);
  assert.equal((await post('pair', {}, { ...local, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post('sync', selection, auth)).status, 403);
  assert.equal((await post('sync', selection, { ...auth, origin: 'null' })).status, 403);
  assert.equal((await post('sync', selection, { ...auth, 'content-type': 'text/plain' })).status, 415);
  assert.match(await (await fetch(base)).text(), /id="pair-player"/);
});

test('one-use pairing survives restart, scopes to the drive, rotates and revokes without deleting archives', async t => {
  const { post, pair, start, read, dir, state, server } = await setup(t);
  const game = path.join(dir, 'games', 'game.zip');
  await writeFile(game, 'original');
  const old = await pair(), valid = await pair();
  assert.equal((await post('sync', selection, old)).status, 403);
  const ack = await post('sync', selection, valid);
  assert.equal(ack.status, 204);
  assert.equal(await ack.text(), '');
  assert.deepEqual(await read(), selection);
  assert.equal((await post('sync', empty, valid)).status, 403);
  const [verifier] = await readdir(state);
  assert.notEqual(await readFile(path.join(state, verifier), 'utf8'), key);
  assert.equal((await (await start(dir)).post('sync', empty, auth)).status, 403);
  await new Promise(resolve => server.close(resolve));
  const next = await start();
  assert.equal((await next.post('sync', empty, auth)).status, 204);
  assert.deepEqual(await read(), empty);
  const rotated = { authorization: 'Bearer ' + 'd'.repeat(64) };
  assert.equal((await next.post('sync', selection, { ...await next.pair(), ...rotated })).status, 204);
  assert.equal((await next.post('sync', empty, auth)).status, 403);
  assert.deepEqual(await read(), selection);
  assert.equal((await next.post('sync', { disconnect: true }, rotated)).status, 204);
  assert.deepEqual(await read(), empty);
  assert.equal((await next.post('sync', selection, rotated)).status, 403);
  assert.equal((await next.post('sync', selection, await next.pair())).status, 204);
  assert.equal((await next.post('revoke', {}, next.local)).status, 204);
  assert.deepEqual(await read(), empty);
  assert.equal((await next.post('sync', selection, auth)).status, 403);
  assert.equal(await readFile(game, 'utf8'), 'original');
});

test('reject paths, extra fields, malformed IDs and unrelated or linked metadata', async t => {
  const { post, pair, file, dir, read } = await setup(t);
  const headers = await pair();
  for (const data of [{}, null, { ...selection, path: '../game.zip' }, { ...empty, fingerprints: [42] },
    { ...empty, fingerprints: ['../game.zip'] }, { ...empty, disconnect: true }]) {
    assert.equal((await post('sync', data, headers)).status, 400);
  }
  const other = path.join(dir, 'other');
  await writeFile(other, JSON.stringify(empty));
  await symlink(other, file);
  assert.equal((await post('sync', selection, headers)).status, 503);
  assert.deepEqual(await read(), empty);
  await rm(file);
  await writeFile(file, '{"unrelated":true}');
  assert.equal((await post('sync', selection, headers)).status, 503);
  assert.deepEqual(await read(), { unrelated: true });
  await rm(file);
  assert.equal((await post('sync', selection, headers)).status, 204);
});

test('dashboard overrides enable pairing only for an explicitly selected root and compatible player', async t => {
  const { dashboardMcp, dashboardOptions } = await import('../src/dashboard-mcp.js');
  const scummweb = await mkdtemp(path.join(tmpdir(), 'bench-pairing-'));
  t.after(() => rm(scummweb, { recursive: true, force: true }));
  const library = path.join(scummweb, 'games');
  await assert.rejects(dashboardOptions({ scummweb, library }), /automatic archive selection/);
  for (const file of ['agent-backbone/src/headless-library.js', 'app/scummbench-library.mjs']) {
    await mkdir(path.dirname(path.join(scummweb, file)), { recursive: true });
    await writeFile(path.join(scummweb, file), '');
  }
  const options = await dashboardOptions({ scummweb, library });
  assert.equal(options.archives, library);
  assert.equal(options.scummweb, scummweb);
  const configured = dashboardMcp(options);
  const ordinary = dashboardMcp({ ...options, archives: undefined });
  t.after(() => Promise.all([configured.close(), ordinary.close()]));
  assert.equal(typeof configured.bridge, 'function');
  assert.equal(ordinary.bridge, undefined);
});
