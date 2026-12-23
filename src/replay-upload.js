import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Agent, request } from 'node:https';
import { digest, requireThat } from './contracts.js';
import { maxIndex, catalog, summary, validateReplay } from '../web/replay-model.js';

const partSize = 16 * 1024 * 1024;
const immutable = 'public, max-age=31536000, immutable';
const tag = /^"[a-f0-9]{32}(?:-[1-9][0-9]*)?"$/;
const catalogKey = 'replays/catalog.json';
const json = 'application/json';
const video = 'video/mp4';

// Runvault terminates the pinned HTTPS proxy session and signs each approved
// operation with the replay-only key. The client never handles an R2 secret.
export function replayTransport(env = process.env, sendRequest = request) {
  const proxy = new URL(env.HTTPS_PROXY);
  requireThat(proxy.protocol === 'http:' && proxy.hostname === '127.0.0.1' && Number(proxy.port) >= 1024
    && proxy.pathname === '/' && !proxy.search && !proxy.hash && proxy.username && proxy.password
    && env.HTTP_PROXY === env.HTTPS_PROXY && env.NODE_EXTRA_CA_CERTS && !env.NO_PROXY && !env.no_proxy
    && env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'Separate replay broker required');
  const agent = new Agent({ proxyEnv: { HTTPS_PROXY: env.HTTPS_PROXY }, keepAlive: false });
  const base = 'https://83e1ce4a70ea388693e8525a772ccefa.r2.cloudflarestorage.com/scummbench-replays/';
  return (method, key, body = Buffer.alloc(0), headers = {}) => new Promise((resolve, reject) => {
    const req = sendRequest(base + key, { agent, method, signal: AbortSignal.timeout(45000),
      headers: { ...headers, 'Content-Length': body.length, Authorization: 'Bearer scummbench_replays_placeholder' },
    }, async response => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          requireThat(size <= maxIndex, 'Oversized reply');
          chunks.push(chunk);
        }
        resolve({ status: response.statusCode, etag: response.headers.etag, headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8') });
      } catch (error) { response.destroy(); reject(error); }
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function bytes(handle, offset, length) {
  const block = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(block, read, length - read, offset + read);
    requireThat(bytesRead, 'Truncated package');
    read += bytesRead;
  }
  return block;
}

async function inspect(handle) {
  const stat = await handle.stat();
  requireThat(stat.isFile(), 'Expected a file');
  const header = await bytes(handle, 0, 44);
  const length = header.readUInt32BE(8);
  requireThat(header.toString('utf8', 0, 8) === 'SCUMMR01' && length <= maxIndex, 'Invalid replay header');
  const index = await bytes(handle, 44, length);
  requireThat(digest(index) === header.toString('hex', 12), 'Corrupt timeline');
  const replay = validateReplay(JSON.parse(index));
  const start = 44 + length;
  requireThat(JSON.stringify(replay) === index.toString() && stat.size === start + replay.size
    && replay.size <= partSize * 10000, 'Invalid package');
  // Only accept the fast-start, video-only container shape produced by export.
  let cursor = start;
  for (const name of ['ftyp', 'moov', 'mdat']) {
    // FFmpeg uses the eight bytes reserved by the free box for the
    // extended mdat length when media grows beyond a 32-bit box.
    if (name === 'mdat') {
      const padding = await bytes(handle, cursor, 8);
      if (padding.readUInt32BE() === 8 && padding.toString('utf8', 4) === 'free') cursor += 8;
    }
    const box = await bytes(handle, cursor, 16);
    const extended = box.readUInt32BE() === 1;
    const size = extended ? Number(box.readBigUInt64BE(8)) : box.readUInt32BE();
    requireThat(box.toString('utf8', 4, 8) === name && size >= (extended ? 16 : 8)
      && size <= stat.size - cursor, 'Unexpected MP4 box');
    cursor += size;
  }
  requireThat(cursor === stat.size, 'Invalid media length');
  const hash = createHash('sha256');
  const parts = [];
  for (let offset = start; offset < stat.size; offset += partSize) {
    const size = Math.min(partSize, stat.size - offset);
    const block = await bytes(handle, offset, size);
    hash.update(block);
    parts.push({ offset, size, hash: digest(block) });
  }
  requireThat(hash.digest('hex') === replay.video, 'Corrupt video');
  return { replay, index, parts };
}

async function ensureObject(send, key, size, hash, type, write) {
  const headers = { 'Content-Type': type, 'Cache-Control': immutable, 'x-amz-meta-sha256': hash };
  let check = await send('HEAD', key);
  if (check.status === 404) {
    const result = await write(headers);
    requireThat([200, 412].includes(result.status), 'Upload failed');
    check = await send('HEAD', key);
  }
  requireThat(check.status === 200 && Number(check.headers['content-length']) === size
    && check.headers['content-type'] === type && check.headers['x-amz-meta-sha256'] === hash
    && check.headers['cache-control'] === immutable, 'Object verification failed');
}

async function putVideo(send, key, handle, parts, headers) {
  const read = async part => {
    const data = await bytes(handle, part.offset, part.size);
    requireThat(digest(data) === part.hash, 'Package changed during upload');
    return data;
  };
  if (parts.length === 1) return send('PUT', key, await read(parts[0]), { ...headers, 'If-None-Match': '*' });
  const result = await send('POST', key + '?uploads', undefined, headers);
  const id = result.body.match(/<UploadId>([A-Za-z0-9+_/=.-]+)<\/UploadId>/)?.[1];
  requireThat(result.status === 200 && id, 'Could not initiate multipart upload');
  const query = 'uploadId=' + encodeURIComponent(id);
  let committed = false;
  try {
    const tags = [];
    for (const [i, part] of parts.entries()) {
      const response = await send('PUT', key + '?partNumber=' + (i + 1) + '&' + query, await read(part));
      requireThat(response.status === 200 && tag.test(response.etag), 'Part failed');
      tags.push('<Part><PartNumber>' + (i + 1) + '</PartNumber><ETag>' + response.etag + '</ETag></Part>');
    }
    const body = Buffer.from('<CompleteMultipartUpload>' + tags.join('') + '</CompleteMultipartUpload>');
    const completed = await send('POST', key + '?' + query, body, { 'Content-Type': 'application/xml', 'If-None-Match': '*' });
    committed = completed.status === 200 && !completed.body.includes('<Error');
    requireThat(committed || completed.status === 412, 'Multipart upload incomplete');
    return completed;
  } finally {
    if (!committed) await send('DELETE', key + '?' + query).catch(() => {});
  }
}

export async function initializeCatalog(send) {
  const first = await send('GET', catalogKey);
  if (first.status === 200) {
    catalog(JSON.parse(first.body));
    return { created: false };
  }
  requireThat(first.status === 404, 'Cannot read catalog');
  const result = await send('PUT', catalogKey, Buffer.from('[]'), {
    'Content-Type': json, 'Cache-Control': 'no-store', 'If-None-Match': '*',
  });
  requireThat([200, 412].includes(result.status), 'Catalog creation failed');
  const confirm = await send('GET', catalogKey);
  requireThat(confirm.status === 200, 'Catalog creation unconfirmed');
  catalog(JSON.parse(confirm.body));
  return { created: result.status === 200 };
}

export async function publishReplay(file, send) {
  const handle = await open(file, 'r');
  try {
    const { replay, index, parts } = await inspect(handle);
    const row = summary(replay, digest(index));
    const url = 'https://scummbench.tsilva.eu/replays.html?run=' + row.id;
    for (let i = 0; i < 4; i++) {
      const current = await send('GET', catalogKey);
      requireThat(current.status === 404 || current.status === 200 && tag.test(current.etag), 'Cannot read catalog');
      const list = current.status === 404 ? [] : catalog(JSON.parse(current.body));
      const old = list.find(entry => entry.id === row.id);
      if (old?.index === row.index) return { url, unchanged: true };
      if (old) requireThat(!old.finished && old.started === row.started && old.game === row.game
        && old.agent === row.agent && old.version === row.version && (row.duration > old.duration
          || row.finished && row.duration === old.duration), 'Conflicting or stale snapshot');
      if (!i) {
        const media = 'replays/' + row.video + '.mp4', timeline = 'replays/' + row.index + '.json';
        await ensureObject(send, media, row.size, row.video, video, h => putVideo(send, media, handle, parts, h));
        await ensureObject(send, timeline, index.length, row.index, json,
          h => send('PUT', timeline, index, { ...h, 'If-None-Match': '*' }));
      }
      const body = Buffer.from(JSON.stringify([row, ...list.filter(entry => entry.id !== row.id)]));
      requireThat(body.length <= maxIndex, 'Catalog limit reached');
      const response = await send('PUT', catalogKey, body, { 'Content-Type': json, 'Cache-Control': 'no-store',
        ...(current.status === 404 ? { 'If-None-Match': '*' } : { 'If-Match': current.etag }) });
      if (response.status === 412) continue;
      requireThat(response.status === 200 && tag.test(response.etag), 'Catalog update failed');
      const confirm = await send('GET', catalogKey);
      requireThat(confirm.status === 200 && catalog(JSON.parse(confirm.body)).some(entry =>
        entry.id === row.id && entry.index === row.index), 'Publication unconfirmed');
      return { url, unchanged: false };
    }
    throw new Error('Concurrent catalog changes');
  } finally { await handle.close(); }
}
