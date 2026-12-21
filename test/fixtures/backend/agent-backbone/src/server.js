// Synthetic game transport. No commercial assets, browser, or solution recipe.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { writeFile, appendFile, mkdir } from 'node:fs/promises';
import { parseArgs } from 'node:util';
const { values } = parseArgs({ options: {
  'no-viewer': { type: 'boolean' }, 'base-url': { type: 'string' }, 'data-dir': { type: 'string' },
  width: { type: 'string' }, height: { type: 'string' }, 'evaluation-log': { type: 'string' },
  'result-file': { type: 'string' }, 'stop-condition': { type: 'string' },
} });
const mode = new URL(values['base-url'] ?? 'https://catalog.invalid').hostname.split('.')[0];
const revision = { repository: mode === 'old-backend' ? 'agentscumm' : 'scummweb', commit_id: ['catalog', 'scummweb', 'cli'].includes(mode)
  ? execFileSync('git', ['-C', import.meta.dirname, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() : 'a'.repeat(40), dirty: false };
let ready = false, captured = false, game, acts = 0;
const full = (Boolean(values['evaluation-log']) && values['stop-condition'] === undefined)
  || (mode === 'scummweb' && Boolean(values['data-dir']));
let sessionId = 'synthetic-session';
// The private frame source remains available with native windows disabled.
let viewerUrl;
if (mode === 'scummweb' && values['no-viewer']) {
  const feed = createServer((req, res) => {
    const status = { game, sessionId, phase: 'ready' };
    if (req.url.endsWith('/status')) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      ...status, frame: { ...status, timestamp: new Date().toISOString(), id: 'abc' } }));
    else if (req.url.endsWith('/frame/abc')) res.writeHead(200, { 'Content-Type': 'image/jpeg' })
      .end(Buffer.from([255, 216, 1, 255, 217]));
    else res.writeHead(404).end();
  });
  feed.listen(0, '127.0.0.1');
  await once(feed, 'listening');
  feed.unref();
  viewerUrl = 'http://127.0.0.1:' + feed.address().port + '/' + 'c'.repeat(48) + '/';
}
async function journal(row) {
  const dir = path.join(values['data-dir'], 'runs');
  await mkdir(dir, { recursive: true });
  await appendFile(path.join(dir, sessionId + '.jsonl'), JSON.stringify({ timestamp: new Date().toISOString(), sessionId, ...row }) + '\n');
}
async function progress(completed, won = false) {
  await journal({ type: 'progress', progress: { game, completed, total: 4, state: 'tracked',
    map_revision: 'f'.repeat(64), won, percent: won ? 100 : completed * 25 } });
}
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') reply(id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'synthetic', version: '1' } });
  if (method === 'tools/list') reply(id, { tools: [
    { name: 'session', description: 'start, close, open_viewer, close_viewer', inputSchema: { type: 'object', properties: {
      operation: { enum: ['start', 'close', 'open_viewer', 'close_viewer'] }, session_id: { type: 'string' },
      run_id: { type: 'string' } } } },
    ...['status', 'act', 'observe', 'list_games'].map(name => ({ name })),
  ] });
  if (method !== 'tools/call') continue;
  if (params.name === 'list_games') reply(id, text({ games: [
    { slug: 'flight-of-the-amazon-queen' }, { slug: 'beneath-a-steel-sky', launchable: false },
  ] }));
  if (params.name === 'status') reply(id, text({ viewerOpen: ready && !values['no-viewer'], ...(ready && { viewerUrl, sessionId, dataDir: values['data-dir'] }), phase: ready ? (mode === 'startup' ? 'loading' : 'ready') : 'idle', game,
    dimensions: { width: mode === 'dimensions' || (mode === 'transient' && !captured) ? 960 : 651, height: 490 }, sourceRevision: revision }));
  if (params.name === 'session') {
    if (params.arguments.operation === 'start' && params.arguments.session_id) {
      reply(id, { ...text({ error: 'invalid session_id', status: { viewerUrl } }), isError: true }); continue;
    }
    if (params.arguments.operation === 'close') { ready = false; reply(id, text({})); continue; }
    if (ready && !params.arguments.restart && game === params.arguments.game) {
      reply(id, text({ viewerUrl, sessionId, game, dataDir: values['data-dir'] })); continue;
    }
    game = params.arguments.game;
    sessionId = params.arguments.run_id ?? 'synthetic-session';
    if (full) {
      await journal({ type: 'launch', game, mode: params.arguments.mode, sourceRevision: revision });
      if (mode === 'missing') await journal({ type: 'progress-error' });
      else await progress(0, mode === 'prewon');
    }
    ready = true; reply(id, text({ viewerUrl, sessionId, game, dataDir: values['data-dir'] }));
  }
  if (params.name === 'observe') { captured = true; reply(id, { content: [image] }); }
  if (params.name === 'act') {
    if (mode === 'exit') process.exit(0);
    if (mode === 'reject') { reply(id, { isError: true, content: [] }); continue; }
    if (full) {
      acts++;
      if (mode === 'invalid') await progress(4);
      else if (mode === 'cross') await journal({ type: 'progress', sessionId: 'other', progress: {} });
      else await progress(acts === 1 ? 2 : 1, acts === 2 && mode === 'win');
      reply(id, { content: [] });
      continue;
    }
    const condition = JSON.parse(values['stop-condition']);
    const receipt = { event: 'success', success: true, reason: 'stop_condition', game: 'flight-of-the-amazon-queen',
      session_id: 'synthetic-session', source_revision: revision, condition,
      detected_at: new Date().toISOString(), elapsed_ms: 1,
      variables: { engine_id: mode === 'corrupt' ? 'wrong' : 'queen', room_id: 71, room_ready: true, native_time_ms: 1 } };
    await appendFile(values['evaluation-log'], JSON.stringify(receipt) + '\n');
    await writeFile(values['result-file'], JSON.stringify(receipt));
    process.exit(0); // Success can close MCP before its final response.
  }
}
