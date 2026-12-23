import { link, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireThat, json, root } from './contracts.js';

export const runStore = () => path.resolve(process.env.SCUMMBENCH_RUNS_DIR ?? path.join(root, 'runs/interactive'));
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Consult only host-owned local manifests. Neither paths nor launch options
// come from a resume request. A closed or scored run can never become live.
export async function unfinished(scope, sessionId) {
  requireThat(uuid.test(scope) && uuid.test(sessionId), 'Invalid session');
  const store = runStore();
  for (const entry of await readdir(store, { withFileTypes: true })) {
    if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
    const directory = path.join(store, entry.name);
    const run = await json(path.join(directory, 'mcp-run.json')).catch(() => null);
    if (run?.run_scope === scope && run.mechanics_session_id === sessionId && run.run_id === entry.name
        && run.directory === directory && run.status === 'in_progress' && run.kind === 'interactive_mcp') return run;
  }
  throw Error('Missing resumable run');
}

// Link a fully written claim into the next generation. Concurrent replacements
// of the same dead PID cannot both win. Never unlink another owner's lock.
export async function claim(directory) {
  const generations = (await readdir(directory)).filter(name => /^owner-\d+$/.test(name)).map(name => +name.slice(6));
  const last = Math.max(0, ...generations);
  if (last) {
    const pid = Number(await readFile(path.join(directory, 'owner-' + last), 'utf8'));
    requireThat(Number.isSafeInteger(pid) && pid > 0, 'Invalid owner');
    try { process.kill(pid, 0); throw Error('Run is still owned'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  const temp = path.join(directory, '.owner-' + randomUUID());
  await writeFile(temp, String(process.pid), { flag: 'wx', mode: 0o600, flush: true });
  try { await link(temp, path.join(directory, 'owner-' + (last + 1))); }
  finally { await rm(temp); }
}

// A newline is the commit marker. Repair only an incomplete final write.
// Never skip a corrupt complete row, even if a later row looks valid.
export async function* journalRows(file) {
  const { size } = await file.stat();
  if (!size) return;
  let tail = Buffer.alloc(0), position = 0;
  for await (const chunk of file.createReadStream({ start: 0, end: size - 1, autoClose: false })) {
    const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    let start = 0, end;
    while ((end = data.indexOf(10, start)) >= 0) {
      const bytes = data.subarray(start, end + 1);
      yield { row: JSON.parse(bytes), bytes, position };
      position += bytes.length;
      start = end + 1;
    }
    tail = data.subarray(start);
    requireThat(tail.length <= 16 * 1024 * 1024, 'Oversized journal entry');
  }
  if (tail.length) { await file.truncate(position); await file.sync(); }
}

export async function restoreAccounting(run, meter) {
  const file = await open(path.join(run.directory, 'mcp.jsonl'), 'a+');
  let partial = false, batches = 0, sequence = run.initial_sequence, cursor = run.initial_cursor;
  run.usage.tool_calls = run.usage.tool_errors = 0;
  try {
    for await (const { row } of journalRows(file)) {
      if (row.type === 'model_usage') {
        requireThat(row.batch === ++batches, 'Invalid usage sequence');
        meter.add(row.calls ?? undefined);
        partial = row.partial;
      }
      if (row.type === 'mcp_request' && row.method === 'tools/call') run.usage.tool_calls++;
      if ((row.type === 'mcp' && row.result?.isError) || row.type === 'mcp_error') run.usage.tool_errors++;
      if (row.type === 'usage_cursor' || (row.type === 'model_usage' && !row.partial)) ({ sequence, cursor } = row);
    }
    if (partial) return { batches }; // Missing cursor forces an explicit coverage gap.
    return { batches, sequence, cursor };
  } finally { await file.close(); }
}
