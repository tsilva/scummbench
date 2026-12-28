import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, appendFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { startDashboard } from '../src/dashboard.js';
import { liveRun } from '../src/live-run.js';
import { digest } from '../src/contracts.js';
import { exportReplay } from '../src/replay.js';
import { initializeCatalog, publishReplay, replayTransport } from '../src/replay-upload.js';
import { validateReplay, position, publishedReplays, openPublished, replayBase } from '../web/replay-model.js';

test('the replay history limit never cuts the beginning off a turn', () => {
  const actions = Array.from({ length: 90 }, (_, i) => ({ n: i + 1, turn: Math.floor(i / 30) + 1, at: i }));
  const { count, recent } = position({ actions, points: [], usage: [] }, 90);
  assert.equal(count, 90);
  assert.equal(recent.length, 60);
  assert.equal(recent.at(-1).n, 31);
});

const makeDir = async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bench-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const now = () => new Date().toISOString();
const fixture = { schema: 1, id: randomUUID(), game: 'queen', agent: 'tester', version: null,
  started: now(), finished: false, offset: 0, duration: 1000, size: 80, video: 'a'.repeat(64),
  actions: [{ n: 1, at: 100, type: 'key', state: 'done', received: 300 }],
  points: [{ at: 350, progress: 5, cost: null, actions: 1 }],
  usage: [{ at: 450, cost: 0.02, tokens: [100, 10, 4] }, { at: 500, cost: null, tokens: null }],
  gaps: [], idle: [] };

test('pointer projection admits ordered button transitions and rejects private or malformed data', () => {
  const event = { at: 100, x: 12, y: 34, buttons: 5 };
  validateReplay({ ...fixture, pointer: [event, { ...event, buttons: 0 }] });
  for (const change of [{ at: 99 }, { at: 1000 }, { buttons: 8 }, { x: -1 }, { y: 1.5 }, { key: 'secret' }])
    assert.throws(() => validateReplay({ ...fixture, pointer: [event, { ...event, ...change }] }));
});

test('only allowlisted click variants can enter a replay', () => {
  const replay = action => ({ ...fixture, actions: [{ ...fixture.actions[0], ...action }] });
  for (const variant of ['right', 'middle', 'double', 'long', 'menu']) {
    validateReplay(replay({ type: 'click', variant }));
  }
  for (const button of ['left', 'right', 'middle']) validateReplay(replay({ type: 'drag', button }));
  validateReplay(replay({ type: 'click', variant: 'long', button: 'right' }));
  validateReplay(replay({ type: 'click', variant: 'double', button: 'middle' }));
  validateReplay(replay({ type: 'click', variant: 'menu', button: 'right' }));
  for (const action of [{ type: 'drag', button: 'private' }, { type: 'move', button: 'left' },
    { type: 'click', variant: 'menu', button: 'middle' }, { type: 'click', variant: 'long', button: 'private' }])
    assert.throws(() => validateReplay(replay(action)));
  assert.throws(() => validateReplay(replay({ variant: 'double' })));
  assert.throws(() => validateReplay(replay({ type: 'click', variant: 'private' })));
  assert.throws(() => validateReplay(replay({ type: 'click', mode: 'right' })));
});

test('scrubbing follows submission, receipt, milestone and usage clocks in both directions', () => {
  const r = validateReplay(fixture);
  assert.equal(position(r, 480).cost, 0.02);
  assert.equal(position(r, 500).cost, null);
  assert.equal(position(r, 350).progress, 5);
  assert.equal(position(r, 300).recent[0].state, 'done');
  assert.equal(position(r, 299).recent[0].state, 'submitted');
  assert.equal(position(r, 299).progress, undefined);
  assert.equal(position(r, 99).count, 0);
  for (const extra of [{ key: 'secret' }, { state: 'raw' }, { received: 1 }, { at: -1 }, { x: 1 },
    { turn: 0 }, { turn: 'private' }, { stepMs: -1 }, { stepMs: 201 }]) {
    assert.throws(() => validateReplay({ ...fixture, actions: [{ ...fixture.actions[0], ...extra }] }));
  }
  assert.throws(() => validateReplay({ ...fixture, points: [{ ...fixture.points[0], progress: 100 }] }));
  assert.throws(() => validateReplay({ ...fixture, raw: {} }));
});

const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264');
test('MCP spectator records without a dashboard, snapshots without stopping and closes cleanly',
  { skip: !ffmpeg && 'FFmpeg with libx264 unavailable' }, async t => {
    const dir = await makeDir(t);
    const jpeg = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=161x121',
      '-frames:v', '1', '-f', 'mjpeg', '-']);
    const game = 'queen', sessionId = 'synthetic';
    const viewer = createServer((req, res) => {
      if (req.url.endsWith('/status')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        phase: 'ready', sessionId, game, recentActions: [{ actionId: 'a', requestId: 'private-request' }],
        frame: { phase: 'ready', sessionId, game, id: 'one', actionId: 'a', step: 0, timestamp: now() } }));
      res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(jpeg);
    });
    viewer.listen(0, '127.0.0.1');
    await once(viewer, 'listening');
    const identity = { run_id: randomUUID(), started_at: now(), game, kind: 'interactive_mcp', label: 'tester' };
    const samples = [];
    const live = liveRun(dir, identity, () => ({ session: sessionId, samples }));
    let stopped = false;
    t.after(async () => { if (!stopped) await live.stop(); viewer.close(); });
    live.setViewer({ viewerUrl: 'http://127.0.0.1:' + viewer.address().port + '/' + 'b'.repeat(48) + '/', sessionId, game }, sessionId);
    const batch = {};
    live.record({ type: 'mcp_request', params: { name: 'act', arguments: {
      request_id: 'private-request', actions: [{ type: 'key', key: 'private' }] } }, timestamp: now() }, batch);
    live.record({ type: 'model_usage', timestamp: now(), calls: [], cumulative_usd: 0.12 });
    samples.push({ timestamp: now(), progress: { state: 'tracked', game, won: false,
      map_revision: 'c'.repeat(64), percent: 5, completed: 1, total: 20 } });
    await live.refresh();
    for (let i = 0; i < 80; i++) {
      if ((await stat(path.join(dir, 'recording.mp4')).catch(() => null))?.size > 1000) break;
      await delay(50);
    }
    const partial = path.join(dir, 'partial.scummreplay'), full = path.join(dir, 'full.scummreplay');
    const snapshot = await exportReplay(dir, partial);
    assert.equal(snapshot.finished, false);
    assert.equal(snapshot.actions, 1);
    live.record({ type: 'mcp', timestamp: now(), params: { name: 'act' }, result: {
      content: [{ type: 'text', text: '{"steps":[{}],"message":"private"}' }] } }, batch);
    await delay(350);
    await live.stop();
    stopped = true;
    await writeFile(path.join(dir, 'run.json'), JSON.stringify({ ...identity, game_id: game,
      finished_at: now(), status: 'stopped', usage: { submitted_actions: 1 } }));
    const result = await exportReplay(dir, full);
    assert.equal(result.finished, true);
    assert.ok(result.duration_ms > snapshot.duration_ms);
    const data = await readFile(full);
    const r = validateReplay(JSON.parse(data.subarray(44, 44 + data.readUInt32BE(8))));
    assert.doesNotMatch(JSON.stringify(r), /private|viewerUrl|map_revision|sessionId/);
    assert.equal(r.points[0].progress, 5);
    assert.equal(r.actions[0].state, 'done');
    assert.equal(r.actions[0].turn, 1);
    assert.ok(Number.isInteger(r.actions[0].stepMs));
    assert.equal(r.usage.at(-1).cost, null);
    assert.equal(digest(data.subarray(44 + data.readUInt32BE(8))), r.video);
    await assert.rejects(exportReplay(dir, full), { code: 'EEXIST' });
    const dashboard = startDashboard({ runsDirectory: dir, registryDirectory: path.join(dir, 'empty') });
    t.after(() => dashboard.close());
    await once(dashboard, 'listening');
    const base = 'http://127.0.0.1:' + dashboard.address().port + '/api/replays';
    const options = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
    assert.equal((await fetch(base)).status, 403);
    const entries = await (await fetch(base, options)).json();
    assert.deepEqual(entries, [{ id: identity.run_id, game, started: identity.started_at }]);
    assert.equal((await fetch(base + '/' + randomUUID() + '.scummreplay', options)).status, 404);
    const download = await fetch(base + '/' + identity.run_id + '.scummreplay', options);
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), data);
    await appendFile(full, 'corrupt');
    await assert.rejects(publishReplay(full, () => assert.fail('transport called')), /Invalid package/);
  });

async function packageFile(dir, data, size = 128) {
  const video = Buffer.alloc(size);
  let i = 0;
  for (const name of ['ftyp', 'moov', 'free', 'mdat']) {
    const length = name === 'mdat' ? size - i : name === 'free' ? 8 : 16;
    video.writeUInt32BE(length, i);
    video.write(name, i + 4);
    i += length;
  }
  const bytes = Buffer.from(JSON.stringify({ ...data, size, video: digest(video) }));
  const header = Buffer.alloc(44);
  header.write('SCUMMR01');
  header.writeUInt32BE(bytes.length, 8);
  header.write(digest(bytes), 12, 'hex');
  const file = path.join(dir, randomUUID() + '.scummreplay');
  await writeFile(file, Buffer.concat([header, bytes, video]));
  return file;
}

test('catalog setup only creates a missing list and verifies concurrent creation', async () => {
  for (const status of [200, 412]) {
    const methods = [];
    const send = async (method, key, body, headers) => {
      assert.equal(key, 'replays/catalog.json');
      methods.push(method);
      if (method === 'GET') return methods.length === 1 ? { status: 404 } : { status: 200, body: '[]' };
      assert.equal(body.toString(), '[]');
      assert.deepEqual(headers, { 'If-None-Match': '*', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return { status };
    };
    assert.deepEqual(await initializeCatalog(send), { created: status === 200 });
    assert.deepEqual(await initializeCatalog(send), { created: false });
    assert.deepEqual(methods, ['GET', 'PUT', 'GET', 'GET']);
  }
  for (const status of [200, 403, 500]) {
    const methods = [];
    await assert.rejects(initializeCatalog(async method => {
      methods.push(method);
      return { status, body: '{}' };
    }));
    assert.deepEqual(methods, ['GET']);
  }
});

test('replay upload pins the separate broker, publishes catalog last and resists stale snapshots', async t => {
  const dir = await makeDir(t);
  const old = await packageFile(dir, fixture);
  const newer = await packageFile(dir, { ...fixture, finished: true, duration: 2000 }, 16 * 1024 * 1024 + 128);
  const objects = new Map(), writes = [];
  let multipart;
  let conflict = true, fail = true;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url);
    assert.equal(req.headers.authorization, 'Bearer scummbench_replays_placeholder');
    assert.equal(url.protocol, 'https:');
    assert.equal(url.host, '83e1ce4a70ea388693e8525a772ccefa.r2.cloudflarestorage.com');
    assert.match(url.pathname, /^\/scummbench-replays\/replays\/(catalog.json|[a-f0-9]{64}\.(mp4|json))$/);
    const key = url.pathname.split('/').at(-1);
    const item = objects.get(key);
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      const headers = {};
      for (const h of ['content-type', 'cache-control', 'x-amz-meta-sha256']) headers[h] = req.headers[h];
      multipart = { key, headers, sizes: [] };
      return res.end('<UploadId>a+/=</UploadId>');
    }
    if (url.searchParams.has('uploadId')) {
      assert.equal(url.searchParams.get('uploadId'), 'a+/=');
      assert.equal(key, multipart.key);
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const data = Buffer.concat(body);
      if (req.method === 'PUT') {
        multipart.sizes.push(data.length);
        assert.equal(Number(url.searchParams.get('partNumber')), multipart.sizes.length);
        return res.writeHead(200, { etag: '"' + digest(data).slice(0, 32) + '"' }).end();
      }
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['if-none-match'], '*');
      assert.deepEqual(multipart.sizes, [16 * 1024 * 1024, 128]);
      assert.match(data.toString(), /<PartNumber>1<.*<PartNumber>2</);
      objects.set(key, { headers: { ...multipart.headers, 'content-length': multipart.sizes[0] + multipart.sizes[1] } });
      return res.end('<CompleteMultipartUploadResult/>');
    }
    if (req.method === 'PUT') {
      if (fail && key.endsWith('.json')) return res.writeHead(503).end();
      if (key === 'catalog.json' && conflict) { conflict = false; return res.writeHead(412).end(); }
      if (item) assert.equal(req.headers['if-match'], item.headers.etag);
      else assert.equal(req.headers['if-none-match'], '*');
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const data = Buffer.concat(body);
      const headers = { etag: '"' + digest(data).slice(0, 32) + '"', 'content-length': data.length };
      for (const h of ['content-type', 'cache-control', 'x-amz-meta-sha256']) if (req.headers[h]) headers[h] = req.headers[h];
      objects.set(key, { data, headers });
      writes.push(key);
      return res.writeHead(200, { etag: headers.etag }).end();
    }
    if (!item) return res.writeHead(404).end();
    res.writeHead(200, item.headers).end(req.method === 'HEAD' ? undefined : item.data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  assert.throws(() => replayTransport({}));
  const proxy = 'http://fake:session@127.0.0.1:' + server.address().port;
  const env = { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NODE_EXTRA_CA_CERTS: 'fixture' };
  assert.throws(() => replayTransport({ ...env, NO_PROXY: '*' }));
  assert.throws(() => replayTransport({ ...env, NODE_TLS_REJECT_UNAUTHORIZED: '0' }));
  const send = replayTransport(env, (url, opts, callback) => request({ ...opts, agent: false,
    hostname: '127.0.0.1', port: server.address().port, path: url }, callback));
  await assert.rejects(publishReplay(old, send), /Upload failed/);
  assert.equal(objects.has('catalog.json'), false);
  fail = false;
  const published = await publishReplay(old, send);
  assert.ok(published.url.endsWith(fixture.id));
  assert.equal(writes.length, 3);
  assert.equal(writes.at(-1), 'catalog.json');
  assert.equal((await publishReplay(old, send)).unchanged, true);
  assert.equal((await publishReplay(newer, send)).url, published.url);
  assert.ok(multipart);
  await assert.rejects(publishReplay(old, send), /stale/);
  const get = async (url, options) => {
    assert.equal(options.credentials, 'omit');
    assert.ok(url.startsWith(replayBase));
    assert.equal(options.cache, url.endsWith('catalog.json') ? 'no-store' : 'force-cache');
    return new Response(objects.get(url.slice(replayBase.length)).data);
  };
  const [entry] = await publishedReplays(get);
  const { replay, src } = await openPublished(entry, get);
  assert.equal(replay.duration, 2000);
  assert.equal(src, replayBase + entry.video + '.mp4');
  await assert.rejects(openPublished(entry, async () => new Response('{}')));
  await assert.rejects(openPublished({ ...entry, index: '../other' }, get));
});

test('multipart failure aborts only the pending upload and preserves the local file', async t => {
  const file = await packageFile(await makeDir(t), fixture, 16 * 1024 * 1024 + 128);
  const calls = [];
  await assert.rejects(publishReplay(file, async (method, key) => {
    calls.push(method);
    if (method === 'POST') return { status: 200, body: '<UploadId>upload</UploadId>' };
    if (method === 'PUT' && key.includes('partNumber=1')) return { status: 200, etag: '"' + 'a'.repeat(32) + '"' };
    if (method === 'DELETE') assert.ok(key.endsWith('?uploadId=upload'));
    return { status: 404 };
  }), /Part failed/);
  assert.deepEqual(calls, ['GET', 'HEAD', 'POST', 'PUT', 'PUT', 'DELETE']);
  assert.ok((await stat(file)).size > 16 * 1024 * 1024);
});
