import { createHash } from 'node:crypto';
import { Agent, request } from 'node:https';
import { mergeResults } from '../web/public-results.js';
import { validateResults } from '../web/results-model.js';

export const R2_PUBLIC_RESULTS_URL = 'https://scummbench-results.tsilva.eu/results/current.json';
export const R2_RESULTS_OBJECT = 'https://83e1ce4a70ea388693e8525a772ccefa.r2.cloudflarestorage.com/scummbench-results/results/current.json';
export const R2_RESULTS_PLACEHOLDER = 'scummbench_results_r2_placeholder';
const maxBytes = 2 * 1024 * 1024;
const validETag = value => typeof value === 'string' && /^"[a-f0-9]{32}(?:-[1-9][0-9]*)?"$/.test(value);

export function r2ResultsTransport(env = process.env, sendRequest = request) {
  const proxy = env.HTTPS_PROXY && new URL(env.HTTPS_PROXY);
  if (!proxy || proxy.protocol !== 'http:' || proxy.hostname !== '127.0.0.1' || !proxy.port
    || !env.NODE_EXTRA_CA_CERTS || env.NO_PROXY || env.no_proxy || env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('Reviewed R2 publisher proxy and TLS verification required');
  }
  const agent = new Agent({ proxyEnv: { HTTPS_PROXY: env.HTTPS_PROXY }, keepAlive: true });
  const send = ({ method, body, headers = {} }) => new Promise((resolve, reject) => {
    const req = sendRequest(R2_RESULTS_OBJECT, {
      agent, method, signal: AbortSignal.timeout(15000),
      headers: { ...headers, Authorization: 'Bearer ' + R2_RESULTS_PLACEHOLDER },
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) req.destroy(new Error('Results size limit'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        let value;
        if (method === 'GET' && response.statusCode === 200) {
          try { value = JSON.parse(Buffer.concat(chunks)); }
          catch { reject(new Error('Invalid stored results JSON')); return; }
        }
        resolve({ status: response.statusCode, etag: response.headers.etag, value });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
  send.close = () => agent.destroy();
  return send;
}

export async function syncR2Results(incoming, { send, now = () => new Date().toISOString() }) {
  validateResults(incoming);
  for (let attempt = 0; attempt < 4; attempt++) {
    const previous = await send({ method: 'GET' });
    if (previous.status !== 200 && previous.status !== 404) throw new Error('R2 results unavailable');
    if (previous.status === 200 && !validETag(previous.etag)) throw new Error('Missing R2 concurrency token');
    const baseline = previous.status === 404 ? { schema_version: 1, games: [] } : previous.value;
    const data = mergeResults(baseline, incoming);
    const revision = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    if (previous.value?.revision === revision) return { revision, unchanged: true };
    const body = JSON.stringify({ ...data, revision, publication: { mode: 'automatic', generated_at: now() } });
    if (Buffer.byteLength(body) > maxBytes) throw new Error('Results size limit');
    const result = await send({
      method: 'PUT', body,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(previous.status === 404 ? { 'If-None-Match': '*' } : { 'If-Match': previous.etag }),
      },
    });
    if (result.status === 412) continue;
    if (result.status !== 200 || !validETag(result.etag)) throw new Error('R2 upload not confirmed');
    return { revision, unchanged: false };
  }
  throw new Error('Concurrent R2 publication; retry required');
}
