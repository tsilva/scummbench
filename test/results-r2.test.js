import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { sampleResults } from '../web/sample-data.js';
import { R2_RESULTS_OBJECT, r2ResultsTransport, syncR2Results } from '../src/r2-results.js';

const firstTag = '"11111111111111111111111111111111"';
const secondTag = '"22222222222222222222222222222222"';

test('R2 retries conditional conflicts using authoritative bytes and preserves both sets of runs', async () => {
  const incoming = structuredClone(sampleResults);
  const competing = structuredClone(sampleResults);
  incoming.games[0].benchmarks = [incoming.games[0].benchmarks[0]];
  competing.games[0].benchmarks = [competing.games[0].benchmarks[1]];
  const writes = [];
  const result = await syncR2Results(incoming, { send: async request => {
    if (request.method === 'GET') return writes.length ? { status: 200, etag: firstTag, value: competing } : { status: 404 };
    writes.push(request);
    return writes.length === 1 ? { status: 412 } : { status: 200, etag: secondTag };
  } });
  assert.equal(writes[0].headers['If-None-Match'], '*');
  assert.equal(writes[1].headers['If-Match'], firstTag);
  assert.equal(writes[1].headers['Cache-Control'], 'no-store');
  const game = JSON.parse(writes[1].body).games.find(candidate => candidate.id === incoming.games[0].id);
  assert.equal(game.benchmarks.length, 2);
  assert.equal(result.unchanged, false);
});

test('R2 rejects missing or weak concurrency tokens and unconfirmed writes', async () => {
  for (const etag of [undefined, 'W/' + firstTag]) {
    await assert.rejects(syncR2Results(sampleResults, {
      send: async request => {
        assert.equal(request.method, 'GET');
        return { status: 200, etag, value: sampleResults };
      },
    }), /concurrency token/);
  }
  await assert.rejects(syncR2Results(sampleResults, {
    send: async request => ({ status: request.method === 'GET' ? 404 : 200 }),
  }), /not confirmed/);
});

test('the R2 client sends the public placeholder only to the pinned object via the trusted proxy', async () => {
  const env = { HTTPS_PROXY: 'http://synthetic@127.0.0.1:18293', NODE_EXTRA_CA_CERTS: '/synthetic/ca.pem' };
  let observed;
  const send = r2ResultsTransport(env, (url, options, callback) => {
    observed = { url, options };
    const request = new EventEmitter();
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = { etag: firstTag };
      callback(response);
      response.emit('end');
    };
    return request;
  });
  try {
    assert.deepEqual(await send({ method: 'HEAD' }), { status: 200, etag: firstTag, value: undefined });
    assert.equal(observed.url, R2_RESULTS_OBJECT);
    assert.equal(observed.options.headers.Authorization, 'Bearer scummbench_results_r2_placeholder');
    assert.deepEqual(observed.options.agent.options.proxyEnv, { HTTPS_PROXY: env.HTTPS_PROXY });
    assert.throws(() => r2ResultsTransport({ ...env, NO_PROXY: '*' }), /proxy/);
    assert.throws(() => r2ResultsTransport({ ...env, HTTPS_PROXY: 'http://remote.invalid:18293' }), /proxy/);
  } finally { send.close(); }
});
