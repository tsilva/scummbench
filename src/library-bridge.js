import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { digest } from './contracts.js';

const site = 'https://scummweb.tsilva.eu';
const format = 'scummweb-selection-v1';
const hash = /^[a-f0-9]{64}$/;
const limit = 4 * 1024 * 1024;

function valid(data) {
  return data?.format === format && Object.keys(data).length === 2 &&
    Array.isArray(data.fingerprints) && data.fingerprints.every(id => typeof id === 'string' && hash.test(id));
}

async function metadata(file) {
  const stat = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > limit) throw Error('Invalid metadata');
  return readFile(file, 'utf8');
}

async function replace(file, content) {
  const temp = file + '.' + randomUUID();
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}

async function selection(directory, data) {
  const file = path.join(directory, 'scummweb-library.json');
  const previous = await metadata(file);
  if (previous !== undefined && !valid(JSON.parse(previous))) throw Error('Unrelated file');
  const next = JSON.stringify({ format, fingerprints: [...new Set(data.fingerprints)].sort() });
  if (previous !== next) await replace(file, next);
}

async function body(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) return;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { return; }
}

// The operator chooses the directory at startup. Only this endpoint accepts
// cross-origin writes. It never returns inventory, paths or game data.
export function libraryBridge(archives, stateDir) {
  let pending, queue = Promise.resolve();
  function serialize(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  return async (request, response, port) => {
    const { headers, method, url } = request;
    const host = '127.0.0.1:' + port;
    const end = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (headers.host !== host) return end(403);
    const local = url !== '/api/library/sync';
    if (local) {
      if (headers.origin !== 'http://' + host || headers['sec-fetch-site'] !== 'same-origin') return end(403);
    } else {
      if (headers.origin !== site) return end(403);
      response.setHeader('Access-Control-Allow-Origin', site);
      response.setHeader('Vary', 'Origin');
      if (method === 'OPTIONS' && headers['access-control-request-method'] === 'POST') {
        response.setHeader('Access-Control-Allow-Methods', 'POST');
        response.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-scummbench-pair');
        if (headers['access-control-request-private-network'] === 'true')
          response.setHeader('Access-Control-Allow-Private-Network', 'true');
        return end(204);
      }
    }
    if (method !== 'POST') return end(405);
    if (headers['content-type'] !== 'application/json') return end(415);
    const key = /^Bearer ([a-f0-9]{64})$/.exec(headers.authorization)?.[1];
    if (!local && !key) return end(403);
    if (Number(headers['content-length']) > limit) return end(413);
    const data = await body(request);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return end(400);
    const disconnect = data.disconnect === true && Object.keys(data).length === 1;
    if (local ? Object.keys(data).length : !disconnect && !valid(data)) return end(400);

    return serialize(async () => {
      const directory = await realpath(archives);
      const verifier = path.join(stateDir, digest(directory) + '.sha256');
      const current = await metadata(verifier);
      if (current !== undefined && !hash.test(current)) throw Error('Invalid verifier');
      if (url === '/api/library/pair') {
        const code = randomBytes(12).toString('hex');
        pending = { code, directory, until: Date.now() + 300000 };
        return end(200, { code: port + '-' + code, paired: Boolean(current) });
      }
      const pairing = !local && headers['x-scummbench-pair'] !== undefined;
      if (pairing) {
        if (disconnect || pending?.directory !== directory || pending.until <= Date.now() ||
            pending.code !== headers['x-scummbench-pair']) return end(403);
        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        await replace(verifier, digest(key));
        try { await selection(directory, data); }
        catch (error) {
          if (current) await replace(verifier, current);
          else await rm(verifier);
          throw error;
        }
        pending = undefined;
        return end(204);
      }
      if (!local && current !== digest(key)) return end(403);
      if (local || disconnect) {
        if (current) {
          await selection(directory, { fingerprints: [] });
          await rm(verifier);
        }
        pending = undefined;
      } else await selection(directory, data);
      return end(204);
    });
  };
}
