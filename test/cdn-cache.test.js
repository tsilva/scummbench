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
