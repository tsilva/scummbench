import { open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { digest } from './contracts.js';

// Capture only the private, native progress channel. Nothing is added to MCP
// observations, and no game or agent process is launched by the results reader.
export function runtimeDescriptor(result, game, allowedRoot) {
  for (const block of result?.content ?? []) {
    if (block.type !== 'text') continue;
    let value; try { value = JSON.parse(block.text); } catch { continue; }
    if (value.game !== game || !/^[A-Za-z0-9_-]{1,128}$/.test(value.sessionId ?? '')
      || typeof value.dataDir !== 'string' || !path.isAbsolute(value.dataDir)) continue;
    const directory = path.resolve(value.dataDir), root = path.resolve(allowedRoot);
    if (directory !== root && !directory.startsWith(root + path.sep)) continue;
    return { directory, allowed_root: root, session_id: value.sessionId };
  }
  return null;
}

// Each live reader consumes only complete, newly appended lines. Final capture
// uses a fresh reader and checks the entire journal, including its last line.
export function nativeReader() {
  let offset = 0, key, rows = [];
  return async (descriptor, final = false) => {
    if (!descriptor) throw new Error('No active session');
    const session = descriptor.session_id;
    const root = await realpath(descriptor.allowed_root);
    const file = await realpath(path.join(descriptor.directory, 'runs', session + '.jsonl'));
    if (!file.startsWith(root + path.sep)) throw new Error('Outside native store');
    const handle = await open(file, 'r');
    try {
      const { size, ino, dev } = await handle.stat();
      const identity = [session, dev, ino].join(':');
      if (key !== identity || size < offset) { rows = []; offset = 0; key = identity; }
      if (size > 64 * 1024 * 1024) throw new Error('Native journal exceeds capture limit');
      if (size > offset) {
        const bytes = Buffer.alloc(size - offset);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
        if (bytesRead !== bytes.length) throw new Error('Incomplete journal read');
        const end = final ? bytesRead : bytes.lastIndexOf(10) + 1;
        const added = [];
        for (const line of bytes.toString('utf8', 0, end).split('\n')) {
          if (!line) continue;
          const event = JSON.parse(line);
          if (event.type !== 'progress' || !event.progress) continue;
          if (event.sessionId !== session) throw new Error('Native session mismatch');
          const { state, game, percent, won, total, completed, map_revision } = event.progress;
          added.push({ timestamp: event.timestamp, session_id: session,
            progress: { state, game, percent, won, total, completed, map_revision } });
        }
        for (const row of added) rows.push(row);
        offset += end;
      }
      return { samples: rows, session };
    } finally { await handle.close(); }
  };
}

export async function captureProgress(directory, descriptor) {
  if (!descriptor) return { state: 'unavailable', reason: 'native_progress_not_recorded' };
  try {
    const { samples: rows } = await nativeReader()(descriptor, true);
    if (!rows.length) return { state: 'unavailable', reason: 'native_progress_not_recorded' };
    const content = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    await writeFile(path.join(directory, 'progress.jsonl'), content, { flag: 'wx', mode: 0o600 });
    return { state: 'available', sha256: digest(content) };
  } catch { return { state: 'unavailable', reason: 'native_progress_capture_unavailable' }; }
}
