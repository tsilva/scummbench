import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { root } from './contracts.js';
import { discover } from './results-feed.js';
import { exportReplay } from './replay.js';
import { headlessRows } from './headless-library.js';
import { inspectProgress } from './regrade.js';
import { renderHeadless } from './headless-replay.js';
import { runId } from '../web/replay-model.js';

// Resolve only run boundaries in the same stores as the loopback explorer.
// The request supplies a UUID, never a path. Archived conversations are excluded.
export async function recordings(runsDirectory) {
  const stores = runsDirectory ? [runsDirectory] : [path.join(root, 'runs'), process.env.SCUMMBENCH_RUNS_DIR].filter(Boolean);
  const found = new Map(), duplicates = new Set();
  function add(row) {
    if (found.has(row.id) && found.get(row.id).directory !== row.directory) duplicates.add(row.id);
    found.set(row.id, row);
  }
  for (const store of new Set(stores.map(s => path.resolve(s)))) {
    for (const { directory, kind } of await discover(store, true, 0, true)) {
      let handle;
      try {
        if (kind === 'headless' || kind === 'batch') {
          for (const row of await headlessRows(directory, kind === 'batch')) add(row);
          continue;
        }
        const journal = path.join(directory, 'recording.jsonl');
        const media = await lstat(path.join(directory, 'recording.mp4'));
        if (!media.isFile() || !media.size || !(await lstat(journal)).isFile()) continue;
        handle = await open(journal, 'r');
        const header = Buffer.alloc(1024);
        await handle.read(header, 0, header.length, 0);
        const { id, started, game } = JSON.parse(header.toString().split('\n')[0]);
        if (typeof id !== 'string' || !runId.test(id) || typeof game !== 'string' || !/^[a-z0-9-]{1,120}$/.test(game)
          || new Date(started).toISOString() !== started) continue;
        add({ id, started, game, directory });
      } catch { /* An incomplete recording must not hide the rest of the library. */ }
      finally { await handle?.close(); }
    }
  }
  for (const id of duplicates) found.delete(id);
  return found;
}

export function replayDownloads(runsDirectory, onCatalog) {
  let exporting = false, rendering;
  return async (request, response, pathname) => {
    if (request.method !== 'GET' || request.headers['sec-fetch-site'] !== 'same-origin') {
      response.writeHead(403).end();
      return;
    }
    const match = /^\/api\/replays\/([a-f0-9-]{36})\.scummreplay$/.exec(pathname);
    if (!match && pathname !== '/api/replays') return response.writeHead(404).end();
    const library = await recordings(runsDirectory);
    await inspectProgress(match ? [library.get(match[1])].filter(Boolean) : library.values());
    if (!match) {
      const rows = [...library.values()].map(({ directory, target, mapRevision, currentRevision, ...row }) => row);
      onCatalog?.(rows);
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(rows));
    }
    const entry = library.get(match[1]);
    if (!entry || entry.playable === false) return response.writeHead(404).end('Recording unavailable.');
    if (exporting || (rendering && rendering.id !== entry.id))
      return response.writeHead(409).end('Another replay is being prepared. Try again shortly.');
    let temp;
    try {
      const name = entry.id + '.scummreplay';
      let file;
      if (entry.headless) {
        rendering ??= { id: entry.id, job: renderHeadless(entry).finally(() => { rendering = null; }) };
        const rendered = await rendering.job;
        file = rendered.file;
        response.setHeader('X-Replay-Source', rendered.mode);
      } else {
        exporting = true;
        temp = await mkdtemp(path.join(tmpdir(), 'scummbench-export-'));
        file = path.join(temp, name);
        const result = await exportReplay(entry.directory, file);
        if (result.run_id !== entry.id) throw new Error('Changed recording');
      }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="' + name + '"', 'Content-Length': (await lstat(file)).size });
      await pipeline(createReadStream(file), response);
    } catch {
      if (!response.headersSent) response.writeHead(409).end('Replay unavailable. Check for complete frames and FFmpeg.');
      else response.destroy();
    } finally {
      if (!entry.headless) exporting = false;
      if (temp) await rm(temp, { recursive: true, force: true });
    }
  };
}
