import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('downstream caches cannot store protected responses', () => {
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  for (const key of ['cloudflare-cdn-cache-control', 'cdn-cache-control']) {
    const directives = [];
    for (const rule of config.headers) {
      for (const header of rule.headers) {
        if (header.key.toLowerCase() === key) directives.push([rule.source, header.value]);
      }
    }
    assert.deepEqual(directives, [['/(.*)', 'no-store']]);
  }
});

test('only the homepage opts in to the anonymous results cache and browsers revalidate', () => {
  const { headers } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const roots = headers.filter(rule => rule.headers.some(header => header.key === 'X-ScummBench-Page'));
  assert.deepEqual(roots.map(rule => rule.source), ['/']);
  assert.deepEqual(Object.fromEntries(roots[0].headers.map(({ key, value }) => [key, value])), {
    'X-ScummBench-Page': 'public-results-v1',
    'Cache-Control': 'public, max-age=0, must-revalidate',
  });
});
