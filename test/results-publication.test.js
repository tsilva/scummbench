import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sampleResults } from '../web/sample-data.js';
import { mergeResults } from '../web/public-results.js';
import { createWandbTransport, defaultWandbConfig } from '../src/wandb.js';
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


test('only trusted publication workers receive explicit executors or scoped environments', () => {
  const command = JSON.stringify([process.execPath, '/synthetic/worker.js']);
  const env = { HOME: '/synthetic', PATH: '/bin', SCUMMBENCH_WANDB_WORKER_COMMAND: command,
    SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command, WANDB_API_KEY: 'synthetic_placeholder',
    HTTPS_PROXY: 'http://capability@127.0.0.1:8283', UNRELATED_TOKEN: 'synthetic-private' };
  const gateway = gatewayEnvironment(env);
  assert.equal(gateway.SCUMMBENCH_WANDB_WORKER_COMMAND, command);
  assert.equal(gateway.UNRELATED_TOKEN, undefined);
  const publication = publicationEnvironment(env);
  assert.equal(publication.SCUMMBENCH_RESULTS_UPLOADER_COMMAND, command);
  assert.equal(publication.HTTPS_PROXY, undefined);
  assert.equal(publication.WANDB_API_KEY, undefined);
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, env);
    const game = cleanEnv();
    for (const name of ['SCUMMBENCH_WANDB_WORKER_COMMAND', 'SCUMMBENCH_RESULTS_UPLOADER_COMMAND',
      'WANDB_API_KEY', 'BLOB_READ_WRITE_TOKEN', 'HTTPS_PROXY', 'UNRELATED_TOKEN']) assert.equal(game[name], undefined);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('results wakeups and explicit W&B workers exclude ambient credentials', () => {
  const command = JSON.stringify([process.execPath, '/synthetic/worker.js']);
  const ambient = {
    WANDB_API_KEY: 'fake-wandb',
    BLOB_READ_WRITE_TOKEN: 'fake-blob',
    HTTPS_PROXY: 'http://synthetic-proxy.invalid',
    INFISICAL_AGENT_VAULT_URL: 'https://app.infisical.com',
  };
  const wandbOnly = { ...ambient, SCUMMBENCH_WANDB_WORKER_COMMAND: command };
  assert.deepEqual(gatewayEnvironment(wandbOnly), {
    SCUMMBENCH_WANDB_WORKER_COMMAND: command,
  });
  const resultsOnly = { ...ambient, SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command };
  assert.deepEqual(gatewayEnvironment(resultsOnly), {
    SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command,
    WANDB_API_KEY: ambient.WANDB_API_KEY,
    HTTPS_PROXY: ambient.HTTPS_PROXY,
    INFISICAL_AGENT_VAULT_URL: ambient.INFISICAL_AGENT_VAULT_URL,
  });
  assert.deepEqual(gatewayEnvironment({ ...wandbOnly, SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command }), {
    SCUMMBENCH_WANDB_WORKER_COMMAND: command,
    SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command,
  });
  assert.deepEqual(publicationEnvironment(resultsOnly), {
    SCUMMBENCH_RESULTS_UPLOADER_COMMAND: command,
  });
  assert.deepEqual(publicationEnvironment(ambient), {});
  assert.deepEqual(publicationEnvironment({ ...ambient, SCUMMBENCH_RESULTS_UPLOADER_COMMAND: '' }), {
    SCUMMBENCH_RESULTS_UPLOADER_COMMAND: '',
  });
});

test('trusted child boundaries retain explicit protected mode and never leak it to players', () => {
  const marker = 'https://app.infisical.com';
  const gateway = gatewayEnvironment({ INFISICAL_AGENT_VAULT_URL: marker, WANDB_API_KEY: 'synthetic-user-key' });
  assert.equal(gateway.INFISICAL_AGENT_VAULT_URL, marker);
  assert.throws(() => createWandbTransport(defaultWandbConfig, gateway), /placeholder/);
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
