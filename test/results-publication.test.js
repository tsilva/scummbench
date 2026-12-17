import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sampleResults } from '../web/sample-data.js';
import { mergeResults } from '../web/public-results.js';
import { R2_PUBLIC_RESULTS_URL } from '../src/r2-results.js';
import { publicationEnvironment } from '../src/results-publication.js';
import { gatewayEnvironment } from '../src/mcp-runtime.js';
import { cleanEnv } from '../src/process.js';
const fixture = () => structuredClone(sampleResults);

test('publication preserves independent versions and rejects conflicting contracts or reassigned run identities', () => {
  const data = fixture();
  const previous = structuredClone(data), incoming = structuredClone(data);
  previous.games[0].benchmarks = [data.games[0].benchmarks[0]];
  incoming.games[0].benchmarks = [data.games[0].benchmarks[1]];
  const merged = mergeResults(previous, incoming);
  assert.equal(merged.games.find(g => g.id === 'flight-of-the-amazon-queen').benchmarks.length, 2);
  assert.equal(mergeResults(merged, incoming).diagnostics.discovered, merged.diagnostics.discovered);
  const conflict = fixture(); conflict.games[0].benchmarks[0].contract.start = 'Other start';
  assert.throws(() => mergeResults(data, conflict), /identity conflict/);
  const reassigned = fixture(); reassigned.games[0].benchmarks[1].runs[0].id = data.games[0].benchmarks[0].runs[0].id;
  assert.throws(() => mergeResults(data, reassigned), /Run identity conflict/);
});

test('the production browser and the legacy results path use the publisher destination', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url)));
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.deepEqual(config.redirects.find(rule => rule.source === '/api/results'), {
    source: '/api/results', destination: R2_PUBLIC_RESULTS_URL, permanent: false,
  });
  assert.ok(app.includes(R2_PUBLIC_RESULTS_URL));
  assert.ok(config.headers.find(rule => rule.source === '/api/results').headers
    .some(header => header.key === 'Cache-Control' && header.value === 'no-store'));
});


test('player metadata and the results uploader stay out of the game environment', () => {
  const command = JSON.stringify([process.execPath, '/synthetic/worker.js']);
  const env = { HOME: '/synthetic', PATH: '/bin', SCUMMBENCH_PLAYER: '{"name":"fixture"}',
    SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command, MODEL_API_KEY: 'synthetic_placeholder',
    HTTPS_PROXY: 'http://capability@127.0.0.1:8283', UNRELATED_TOKEN: 'synthetic-private' };
  const gateway = gatewayEnvironment(env);
  assert.equal(gateway.SCUMMBENCH_PLAYER, env.SCUMMBENCH_PLAYER);
  assert.equal(gateway.SCUMMBENCH_RESULTS_UPLOADER_COMMAND, command);
  assert.equal(gateway.UNRELATED_TOKEN, undefined);
  const publication = publicationEnvironment(env);
  assert.equal(publication.SCUMMBENCH_RESULTS_UPLOADER_COMMAND, command);
  assert.equal(publication.SCUMMBENCH_PLAYER, undefined);
  assert.equal(publication.HTTPS_PROXY, undefined);
  assert.equal(publication.MODEL_API_KEY, undefined);
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, env);
    const game = cleanEnv();
    for (const name of ['SCUMMBENCH_PLAYER', 'SCUMMBENCH_RESULTS_UPLOADER_COMMAND',
      'MODEL_API_KEY', 'BLOB_READ_WRITE_TOKEN', 'HTTPS_PROXY', 'UNRELATED_TOKEN']) assert.equal(game[name], undefined);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('the gateway and results wakeups exclude ambient credentials', () => {
  const command = JSON.stringify([process.execPath, '/synthetic/worker.js']);
  const ambient = {
    MODEL_API_KEY: 'synthetic',
    BLOB_READ_WRITE_TOKEN: 'synthetic',
    HTTPS_PROXY: 'http://synthetic-proxy.invalid',
    INFISICAL_AGENT_VAULT_URL: 'https://app.infisical.com',
  };
  const resultsOnly = { ...ambient, SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command };
  assert.deepEqual(gatewayEnvironment(ambient), {});
  assert.deepEqual(gatewayEnvironment(resultsOnly), { SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command });
  assert.deepEqual(publicationEnvironment(resultsOnly), {
    SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command,
  });
  assert.deepEqual(publicationEnvironment(ambient), {});
  assert.deepEqual(publicationEnvironment({ ...ambient, SCUMMBENCH_RESULTS_UPLOADER_COMMAND: '' }), {
    SCUMMBENCH_RESULTS_UPLOADER_COMMAND: '',
  });
});

test('protected service settings stay outside gameplay and publication', () => {
  const marker = 'https://app.infisical.com';
  const gateway = gatewayEnvironment({ INFISICAL_AGENT_VAULT_URL: marker, MODEL_API_KEY: 'synthetic-user-key' });
  assert.deepEqual(gateway, {});
  const publication = publicationEnvironment({ INFISICAL_AGENT_VAULT_URL: marker, BLOB_READ_WRITE_TOKEN: 'synthetic-user-token' });
  assert.deepEqual(publication, {});
  const old = process.env.INFISICAL_AGENT_VAULT_URL, oldBlob = process.env.BLOB_READ_WRITE_TOKEN;
  try {
    process.env.INFISICAL_AGENT_VAULT_URL = marker;
    process.env.BLOB_READ_WRITE_TOKEN = 'synthetic-blob-token';
    assert.equal(cleanEnv().INFISICAL_AGENT_VAULT_URL, undefined);
    assert.equal(cleanEnv().BLOB_READ_WRITE_TOKEN, undefined);
  } finally {
    if (old === undefined) delete process.env.INFISICAL_AGENT_VAULT_URL; else process.env.INFISICAL_AGENT_VAULT_URL = old;
    if (oldBlob === undefined) delete process.env.BLOB_READ_WRITE_TOKEN; else process.env.BLOB_READ_WRITE_TOKEN = oldBlob;
  }
});
