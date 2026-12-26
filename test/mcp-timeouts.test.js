import test from 'node:test';
import assert from 'node:assert/strict';
import { clientTimeout, gatewayTimeout } from '../src/process.js';

test('cold starts and long gesture batches get headroom across both MCP hops', () => {
  for (const [name, args, inner] of [
    ['session', { operation: 'start' }, 180_000],
    ['act', { actions: [['w', 10000]] }, 300_000],
    ['session', { operation: 'close' }, 600_000],
    ['session', { operation: 'resume' }, 600_000]
  ]) {
    const worker = gatewayTimeout(name, args);
    assert(worker > inner);
    assert(clientTimeout(name, args) > worker);
    assert(Number.isSafeInteger(clientTimeout(name, args)));
  }
  assert.equal(gatewayTimeout('session', { operation: 'resume' }), 3_600_000);
  for (const [name, args] of [['session', { operation: 'status' }], ['status'], ['list_games']]) {
    assert.equal(gatewayTimeout(name, args), 60_000);
    assert.equal(clientTimeout(name, args), 90_000);
  }
});
