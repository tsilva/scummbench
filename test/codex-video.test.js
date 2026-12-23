import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { videoAdapter, decodeVideo } from '../scripts/codex-video.js';
import { observeHistory } from '../src/observe.js';

const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

const call = (name, args) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

test('decodes an actual MP4 in sample order including repeats, without forwarding the blob', { skip: !ffmpeg }, async t => {
  const colors = ['red', 'blue'].map(color => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi',
    '-i', 'color=' + color + ':size=32x32', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-']));
  const state = { frame: { width: 32, height: 32, history: { earliest_ms: 0, now_ms: 750, fps: 8 } },
    session: { readFrames: () => [0, 0, 500].map(ms => ({ ms, png: colors[Number(ms > 0)] })) } };
  const args = { from_ms: 0, fps: 4, format: 'video' };
  const result = await observeHistory(state, args);
  const dashboard = createServer((req, res) => {
    req.resume();
    res.end(JSON.stringify({ id: 1, jsonrpc: '2.0', result }));
  });
  const port = await listen(t, videoAdapter(await listen(t, dashboard)));
  const response = await fetch('http://127.0.0.1:' + port + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: call('observe', args)
  });
  const [meta, ...images] = (await response.json()).result.content;
  const info = JSON.parse(meta.text);
  assert.deepEqual(info.sample_ms, [0, 0, 500]);
  assert.equal(info.mp4_sha256, createHash('sha256').update(Buffer.from(result.content[1].resource.blob, 'base64')).digest('hex'));
  assert.equal(images.length, 3);
  assert.ok(images.every(b => b.type === 'image' && b.mimeType === 'image/png'));
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-f', 'image2pipe', '-i', '-', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { input: Buffer.concat(images.map(b => Buffer.from(b.data, 'base64'))) });
  assert.deepEqual([0, 1, 2].map(i => pixels[i * 32 * 32 * 3] > 200), [true, true, false]);
  assert.ok(pixels[2 * 32 * 32 * 3 + 2] > 200);
  result.content[0].text = JSON.stringify({ ...info, sample_ms: [0, 500] });
  await assert.rejects(decodeVideo(result), /count mismatch/);
});

test('loopback adapter preserves sessions and calls once, rejects browser requests and fails closed on missing clips', async t => {
  const seen = [];
  const dashboard = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push([req.method, req.headers['mcp-session-id'], body]);
    if (req.method === 'DELETE') return res.writeHead(204).end();
    res.setHeader('Mcp-Session-Id', 'example');
    res.end(JSON.stringify({ id: 1, jsonrpc: '2.0', result: { content: [{ type: 'text', text: '{}' }] } }));
  });
  const url = 'http://127.0.0.1:' + await listen(t, videoAdapter(await listen(t, dashboard))) + '/mcp';
  const headers = { 'content-type': 'application/json' };
  const act = call('act', { actions: [['w', 100]] });
  const video = call('observe', { format: 'video', from_ms: 0 });
  assert.equal((await fetch(url, { method: 'POST', headers: { origin: 'https://example.org' } })).status, 403);
  const first = await fetch(url, { method: 'POST', headers, body: act });
  headers['mcp-session-id'] = first.headers.get('mcp-session-id');
  assert.equal((await first.json()).result.content[0].text, '{}');
  const second = await fetch(url, { method: 'POST', headers, body: video });
  assert.equal((await second.json()).result.isError, true);
  assert.equal((await fetch(url, { method: 'DELETE', headers })).status, 204);
  assert.deepEqual(seen, [['POST', undefined, act], ['POST', 'example', video], ['DELETE', 'example', '']]);
});
