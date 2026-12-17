import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { root } from '../src/contracts.js';
import { R2_PUBLIC_RESULTS_URL, r2ResultsTransport, syncR2Results } from '../src/r2-results.js';

const stateDirectory = path.join(root, '.internal/publication');
const send = r2ResultsTransport();
try {
  const command = process.argv.slice(2).join(' ');
  if (command === '--check') {
    const result = await send({ method: 'HEAD' });
    if (result.status !== 200 && result.status !== 404) throw new Error('R2 identity check failed');
    console.log(JSON.stringify({ ok: true, read_only: true, credential_mode: 'public-placeholder', item_count: result.status === 200 ? 1 : 0 }));
  } else if (command === '--seed-legacy') {
    const snapshot = JSON.parse(await readFile(path.join(stateDirectory, 'r2-migration.json'), 'utf8'));
    const result = await syncR2Results(snapshot, { send });
    console.log(JSON.stringify({ ok: true, revision: result.revision, unchanged: result.unchanged }));
  } else if (process.argv.length === 2) {
    const publisher = JSON.parse(await readFile(path.join(root, 'local/results-publication.json'), 'utf8'));
    if (publisher.version !== 1 || publisher.enabled !== true || publisher.provider !== 'r2'
      || publisher.url !== R2_PUBLIC_RESULTS_URL) throw new Error('Invalid R2 results destination');
    const incoming = JSON.parse(await readFile(path.join(stateDirectory, 'outbox.json'), 'utf8'));
    const result = await syncR2Results(incoming, { send });
    const pending = path.join(stateDirectory, 'receipt.' + process.pid + '.pending');
    await writeFile(pending, JSON.stringify({
      status: 'published', revision: incoming.revision, public_revision: result.revision,
      destination: publisher.url, checked_at: new Date().toISOString(),
    }) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(pending, path.join(stateDirectory, 'receipt.json'));
  } else throw new Error('Invalid publisher command');
} catch {
  process.exitCode = 1;
} finally {
  send.close();
}
