// Dedicated child process. The dashboard supplies a trusted backbone and
// edition root, never module paths or executable code from a saved attempt.
import { once } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { frameMs } from './recording.js';

const [checkout, games] = process.argv.slice(2);
const { createHeadlessPool } = await import(pathToFileURL(path.join(checkout, 'agent-backbone/src/headless.js')));
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { recording, frames } = JSON.parse(Buffer.concat(chunks));
const pool = await createHeadlessPool(games);
let count = 0;
await pool.verify(recording, frames, undefined, {
  interval: frameMs,
  async write(png) {
    if (!process.stdout.write(png)) await once(process.stdout, 'drain');
    count++;
  }
});
if (count !== Math.ceil(recording.elapsed / frameMs) + 1) throw Error('Incomplete video');
