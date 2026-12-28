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

test('only the two public shells opt in with distinct markers and browser revalidation', () => {
  const { headers } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const roots = headers.filter(rule => rule.headers.some(header => header.key === 'X-ScummBench-Page'));
  assert.deepEqual(roots.map(rule => rule.source), ['/', '/replays.html']);
  for (const [index, marker] of ['public-results-v1', 'public-replays-v1'].entries()) {
    assert.deepEqual(Object.fromEntries(roots[index].headers.map(({ key, value }) => [key, value])), {
      'X-ScummBench-Page': marker,
      'Cache-Control': 'public, max-age=0, must-revalidate',
    });
  }
});
