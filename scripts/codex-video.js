// Optional loopback adapter for MCP clients that accept images but cannot
// consume embedded video. The dashboard remains the only gameplay endpoint.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { cleanEnv } from '../src/process.js';

const limit = 12 * 1024 * 1024;
const signature = Buffer.from('89504e470d0a1a0a', 'hex');

function unpack(pngs, count) {
  const images = [];
  let pos = 0;
  while (pos < pngs.length) {
    const start = pos;
    if (!pngs.subarray(pos, pos + 8).equals(signature)) throw Error('Bad PNG');
    pos += 8;
    for (;;) {
      const length = pngs.readUInt32BE(pos);
      const type = pngs.toString('ascii', pos + 4, pos + 8);
      pos += 12 + length;
      if (pos > pngs.length) throw Error('Short PNG');
      if (type === 'IEND') break;
    }
    images.push({ type: 'image', mimeType: 'image/png', data: pngs.toString('base64', start, pos) });
  }
  if (images.length !== count) throw Error('Frame count mismatch');
  return images;
}

export async function decodeVideo(result) {
  const [metadata, media] = result.content;
  const info = JSON.parse(metadata.text);
  const count = info.sample_ms?.length;
  if (info.format !== 'video' || !Array.isArray(info.sample_ms) || !count || count > 64 ||
      media?.type !== 'resource' || media.resource?.mimeType !== 'video/mp4') throw Error('Unsupported clip');
  const clip = Buffer.from(media.resource.blob, 'base64');
  if (!clip.length || clip.length > limit) throw Error('Invalid size');
  const pngs = await new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'pipe',
      '-threads', '1', '-f', 'mov', '-i', 'pipe:0', '-map', '0:v:0', '-fps_mode', 'passthrough',
      '-frames:v', String(count + 1), '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'],
    { env: cleanEnv(), encoding: 'buffer', timeout: 30000, maxBuffer: limit, killSignal: 'SIGKILL' },
    (err, output) => err ? reject(err) : resolve(output));
    child.stdin.on('error', reject);
    child.stdin.end(clip);
  });
  const images = unpack(pngs, count);
  return { ...result, content: [{ type: 'text', text: JSON.stringify({ ...info,
    decoded_as: 'image/png', mp4_sha256: createHash('sha256').update(clip).digest('hex') }) }, ...images] };
}

export function videoAdapter(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Expected local dashboard port');
  const url = 'http://127.0.0.1:' + port + '/mcp';
  return createServer(async (req, res) => {
    const fail = code => res.writeHead(code).end();
    if (req.headers.host !== '127.0.0.1:' + req.socket.localPort || req.headers.origin !== undefined ||
        req.headers['sec-fetch-site'] !== undefined || req.url !== '/mcp') return fail(403);
    if (!['POST', 'DELETE'].includes(req.method)) return fail(405);
    const headers = {};
    for (const key of ['content-type', 'mcp-session-id', 'mcp-protocol-version'])
      if (req.headers[key]) headers[key] = req.headers[key];
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) return fail(413);
        chunks.push(chunk);
      }
      const body = size ? Buffer.concat(chunks) : undefined;
      const upstream = await fetch(url, { method: req.method, headers, body, redirect: 'error' });
      for (const key of ['content-type', 'mcp-session-id'])
        if (upstream.headers.has(key)) res.setHeader(key, upstream.headers.get(key));
      const data = Buffer.from(await upstream.arrayBuffer());
      if (upstream.status !== 200 || !body) return res.writeHead(upstream.status).end(data);
      const { method, params } = JSON.parse(body);
      if (method === 'tools/list') {
        const reply = JSON.parse(data);
        const tool = reply.result?.tools.find(t => t.name === 'observe');
        if (tool) tool.description += ' This adapter decodes MP4 into ordered PNGs matching sample_ms. Limit video to 64 samples and 12 MiB decoded PNGs.';
        return res.end(JSON.stringify(reply));
      }
      if (method !== 'tools/call' || params?.name !== 'observe' || params.arguments?.format !== 'video')
        return res.end(data);
      const reply = JSON.parse(data);
      if (!reply.result || reply.result.isError) return res.end(data);
      try {
        reply.result = await decodeVideo(reply.result);
      } catch {
        reply.result = { isError: true, content: [{ type: 'text',
          text: 'MP4 decode failed. Check FFmpeg, shorten the interval or use format frames.' }] };
      }
      res.end(JSON.stringify(reply));
    } catch { fail(502); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = videoAdapter(Number(process.argv[2]));
  server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/mcp'));
}
