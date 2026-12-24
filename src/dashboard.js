import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spectatorResource } from './spectator.js';
import { replayDownloads } from './replay-download.js';
import { createResultsFeed } from './results-feed.js';

export function startDashboard({ host = '127.0.0.1', port = 0, mcp, fonts, withArtwork, runsDirectory, registryDirectory } = {}) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('Dashboard requires a loopback host.');
  const root = fileURLToPath(new URL('../web/', import.meta.url));
  const resultsFeed = createResultsFeed({ runsDirectory, registryDirectory, localCosts: true });
  let headless = new Set(), listed = 0;
  const downloads = replayDownloads(runsDirectory, rows => {
    headless = new Set(rows.filter(row => row.headless && row.live).map(row => row.id));
    listed = Date.now();
  });
  let active = new Set(), refreshed = 0;
  const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.woff2': 'font/woff2', '.ttf': 'font/ttf' };
  const server = createServer(async (request, response) => {
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://games.scummweb.tsilva.eu; media-src 'self' blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (mcp?.bridge && ['/api/library/pair', '/api/library/revoke', '/api/library/sync'].includes(request.url)) {
      try { await mcp.bridge(request, response, server.address().port); }
      catch { if (!response.headersSent) response.writeHead(503); response.end(); }
      return;
    }
    // The live feed contains local run metadata. A loopback bind alone does not
    // prevent DNS rebinding or cross-origin requests from unrelated websites.
    try {
      const authority = new URL(`http://${request.headers.host}`);
      const origin = request.headers.origin && new URL(request.headers.origin);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(authority.hostname)
        || (origin && (origin.protocol !== 'http:' || origin.host !== authority.host))) throw new Error('Untrusted origin');
    } catch { response.writeHead(403); response.end('Forbidden'); return; }
    if (mcp && request.url === '/mcp') {
      try { await mcp.handle(request, response); }
      catch { if (!response.headersSent) response.writeHead(503); response.end(); }
      return;
    }
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405); response.end(); return; }
    try {
      const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      if (mcp?.library && pathname === '/api/library') {
        if (request.headers['sec-fetch-site'] !== 'same-origin') return response.writeHead(403).end();
        const body = JSON.stringify(await mcp.library());
        return response.writeHead(200, { 'Content-Type': 'application/json' }).end(request.method === 'HEAD' ? undefined : body);
      }
      if (pathname === '/api/replays' || pathname.startsWith('/api/replays/')) {
        await downloads(request, response, pathname);
        return;
      }
      if (pathname === '/api/results') {
        try {
          const data = await resultsFeed();
          active = new Set(data.games.flatMap(game => game.benchmarks.flatMap(version =>
            version.runs.filter(run => run.live).map(run => run.id))));
          refreshed = Date.now();
          const content = JSON.stringify(data);
          response.setHeader('Content-Type', 'application/json; charset=utf-8');
          response.writeHead(200); response.end(request.method === 'HEAD' ? undefined : content);
        } catch { response.writeHead(503, { 'Content-Type': 'application/json' }); response.end('{"error":"Results temporarily unavailable"}'); }
        return;
      }
      const watch = /^\/api\/live\/([a-f0-9-]{36})\/(actions|frame)$/.exec(pathname);
      const diagnostic = watch && headless.has(watch[1]) && Date.now() - listed < 15000;
      if (diagnostic && request.headers['sec-fetch-site'] !== 'same-origin') return response.writeHead(403).end();
      if (diagnostic || (watch && active.has(watch[1]) && Date.now() - refreshed < 15000)) {
        const { type, data } = await spectatorResource(watch[1], watch[2], diagnostic);
        response.writeHead(200, { 'Content-Type': type }).end(request.method === 'HEAD' ? undefined : data);
        return;
      }
      if (fonts?.has(pathname)) {
        response.writeHead(200, { 'Content-Type': 'font/woff2' });
        response.end(request.method === 'HEAD' ? undefined : fonts.get(pathname));
        return;
      }
      const file = path.resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
      if (!file.startsWith(root) || !mime[path.extname(file)]) { response.writeHead(404); response.end('Not found'); return; }
      // Only the loopback server boots the spectator. The hosted page starts
      // directly at app.js and publishes no local-only modules.
      let content = file === path.join(root, 'index.html')
        ? (await readFile(file, 'utf8')).replace('src="./app.js"', 'src="./spectator.js"')
        : await readFile(file);
      if (mcp?.bridge && file === path.join(root, 'index.html')) {
        content = content.replace('<a class="text-button" id="manage-games"',
          '<button class="text-button" id="pair-player">Pair local player</button><a class="text-button" id="manage-games"');
      }
      if (withArtwork && file === path.join(root, 'library.js')) content = withArtwork(content.toString('utf8'));
      response.setHeader('Content-Type', mime[path.extname(file)]);
      response.writeHead(200); response.end(request.method === 'HEAD' ? undefined : content);
    } catch { if (!response.headersSent) response.writeHead(404).end('Not found'); }
  });
  server.on('error', error => { console.error(`Preview could not start: ${error.code ?? 'unknown error'}.`); process.exitCode = 1; });
  server.listen(port, host, () => {
    const address = server.address(), urlHost = host.includes(':') ? `[${host}]` : host;
    console.log(`ScummBench results: http://${urlHost}:${address.port}/`);
    if (mcp) console.log(`ScummBench MCP: http://${urlHost}:${address.port}/mcp`);
    console.log(`Sample preview: http://${urlHost}:${address.port}/?demo=1`);
  });
  return server;
}
