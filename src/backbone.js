import path from 'node:path';
import { access, realpath } from 'node:fs/promises';
import { root, json, requireThat } from './contracts.js';

// Resolve ScummWEB itself, never an AgentSCUMM launcher or its old server.
// The sibling default supports editable checkouts; other layouts select an
// absolute checkout explicitly or through SCUMMWEB_DIR.
async function resolveCheckout(directory = process.env.SCUMMWEB_DIR ?? path.resolve(root, '../scummweb')) {
  requireThat(typeof directory === 'string' && path.isAbsolute(directory), 'Absolute ScummWEB checkout required');
  const checkout = await realpath(directory);
  requireThat((await json(path.join(checkout, 'package.json'))).name === 'scummweb', 'Not a ScummWEB checkout');
  return checkout;
}

export async function resolveHeadless(directory = process.env.SCUMMWEB_DIR) {
  // A local dashboard pin also selects the engine for stdio and research.
  // An explicit CLI path or environment override remains independent.
  if (directory === undefined) {
    const local = await json(path.join(root, '.local/dashboard.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return {};
    });
    directory = local.scummweb;
  }
  const checkout = await resolveCheckout(directory);
  await access(path.join(checkout, 'agent-backbone/src/headless.js'));
  return { directory: checkout };
}

export async function resolveBackbone(directory) {
  const checkout = await resolveCheckout(directory);
  const server = path.join(checkout, 'agent-backbone/src/server.js');
  await access(server);
  return { directory: checkout, server };
}
