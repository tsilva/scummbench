import { siteFonts } from '../scripts/site-fonts.js';
import { catalogPreviews, siteArtwork } from '../scripts/site-artwork.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, cp, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('site font downloads reject substituted bytes and missing files', async () => {
  await assert.rejects(siteFonts(async () => new Response('wrong bytes')), /Unexpected font bytes/);
  await assert.rejects(siteFonts(async () => new Response(null, { status: 404 })), /HTTP 404/);
});

test('artwork previews follow WebP fallbacks and include only catalog images', () => {
  const cover = { width: 90, height: 120, placeholder: 'cover' };
  const hero = { width: 160, height: 90, placeholder: 'hero' };
  const shot = { width: 64, height: 48, placeholder: 'shot' };
  const manifest = {
    files: {
      cover: { key: 'artwork/cover.webp', ...cover },
      hero: { key: 'artwork/hero.webp', ...hero },
      original: { key: 'artwork/source.png', ...shot },
      fallback: { key: 'artwork/shot.webp' },
      unrelated: { key: 'artwork/other.webp', ...cover },
    },
    images: { original: { fallback: 'fallback' } },
  };
  const game = { poster: 'cover.webp', hero: 'hero.webp', screenshots: [{ src: 'shot.webp?v=1' }] };
  assert.deepEqual(catalogPreviews(manifest, [game, game]), {
    'cover.webp': cover, 'hero.webp': hero, 'shot.webp?v=1': shot,
  });
  delete manifest.files.original.placeholder;
  assert.throws(() => catalogPreviews(manifest, [game]), /Missing ScummWEB preview/);
});

test('production rejects missing or modified artwork manifests', async () => {
  await assert.rejects(siteArtwork(async () => new Response(null, { status: 404 })), /HTTP 404/);
  await assert.rejects(siteArtwork(async () => new Response('{}')), /Unexpected artwork manifest bytes/);
});

// Exercise the real publisher in an isolated checkout with no private artifacts.
test('public build preserves unknown metrics and rejects extra output or linked assets', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'scummbench-public-build-'));
  try {
    await mkdir(path.join(root, 'scripts'));
    await cp(new URL('../scripts/build-results.js', import.meta.url), path.join(root, 'scripts/build-results.js'));
    await writeFile(path.join(root, 'scripts/site-artwork.js'), `export const siteArtwork = () => source =>
      source.replace('const artworkPreviews = {};', 'const artworkPreviews = {"sample":"synthetic-preview"};');`);
    await writeFile(path.join(root, 'scripts/site-fonts.js'), `export const siteFonts = () => new Map([
      ['/fonts/inter-variable.woff2', Buffer.from('body')],
      ['/fonts/space-grotesk.woff2', Buffer.from('display')],
      ['/fonts/space-grotesk-ext.woff2', Buffer.from('extended')],
    ]);`);
    await cp(new URL('../web/', import.meta.url), path.join(root, 'web'), { recursive: true });
    await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
    await mkdir(path.join(root, 'runs'));
    await writeFile(path.join(root, 'runs/private.json'), 'private evidence');
    const build = () => execFileSync(process.execPath, ['scripts/build-results.js'], {
      cwd: root, env: { ...process.env, VERCEL_GIT_COMMIT_SHA: 'a'.repeat(40) }, stdio: 'pipe',
    });
    build();
    const source = JSON.parse(await readFile(path.join(root, 'web/results.json')));
    const published = JSON.parse(await readFile(path.join(root, 'dist/results.json')));
    assert.deepEqual(published, source);
    const html = await readFile(path.join(root, 'dist/index.html'), 'utf8');
    assert.match(html, /<script type="module" src="\.\/app\.js">/);
    assert.match(html, /href=".\/replays.html"/);
    assert.doesNotMatch(html, /data:font|fonts\.gstatic|fonts\/space-grotesk/);
    const css = await readFile(path.join(root, 'dist/styles.css'), 'utf8');
    for (const [file, value] of [['inter-variable', 'body'], ['space-grotesk', 'display'], ['space-grotesk-ext', 'extended']]) {
      assert.ok(css.includes('./fonts/' + file + '.woff2'));
      assert.equal(await readFile(path.join(root, 'dist/fonts', file + '.woff2'), 'utf8'), value);
    }
    // The CDN serves these ES modules from one immutable directory. A missing
    // dependency here would work on loopback but fail on the public homepage.
    const modules = new Set(['app.js', 'chart.js', 'results-model.js', 'live-results.js', 'sample-data.js',
      'replays.js', 'stream.js', 'library.js', 'catalog.js', 'library-query.js', 'action-overlay.js', 'watch.js', 'replay-model.js']);
    for (const name of modules) {
      const file = path.join(root, 'dist', name);
      execFileSync(process.execPath, ['--check', file]);
      const code = await readFile(file, 'utf8');
      for (const [, dependency] of code.matchAll(/(?:from\s*|import\s*\(?\s*)["']\.\/([^"'?]+)["']/g)) {
        assert.ok(modules.has(dependency), name + ' imports unpublished ' + dependency);
      }
    }
    const app = await readFile(path.join(root, 'dist/app.js'), 'utf8');
    assert.match(app, /from '.\/library\.js'/);
    assert.doesNotMatch(app, /createLibrary|synthetic-preview/);
    const library = await readFile(path.join(root, 'dist/library.js'), 'utf8');
    assert.match(library, /synthetic-preview/);
    assert.doesNotMatch(library, /raw\.githubusercontent\.com/);
    for (const file of ['watch.css', 'watch.js', 'action-overlay.js', 'replay-model.js', 'replays.html', 'replays.js', 'stream.js', 'replays.css']) {
      const content = await readFile(path.join(root, 'dist', file), 'utf8');
      assert.doesNotMatch(content, /api\/live|viewerUrl|SCUMMBENCH_REPLAY_ENDPOINT|recording.jsonl/);
    }
    const viewer = await readFile(path.join(root, 'dist/replays.html'), 'utf8');
    const robots = await readFile(path.join(root, 'dist/robots.txt'), 'utf8');
    assert.deepEqual(robots.split('\n').filter(line => line && !line.startsWith('#')), [
      'User-agent: meta-webindexer', 'Disallow: /?', 'Disallow: /index.html', 'Disallow: /replays.html?',
      'User-agent: *', 'Allow: /',
    ]);
    assert.ok(html.includes('<link rel="canonical" href="https://scummbench.tsilva.eu/">'));
    assert.ok(viewer.includes('<link rel="canonical" href="https://scummbench.tsilva.eu/replays.html">'));
    for (const page of [html, viewer]) {
      assert.ok(page.includes(`<meta name="release" content="${'a'.repeat(40)}">`));
      assert.ok(page.includes('href="./library.css"'));
    }
    assert.ok(viewer.includes('src="./replays.js"'));
    assert.ok(viewer.includes('href="./replays.css"'));
    assert.doesNotMatch(html, /spectator\.(js|css)/);
    assert.doesNotMatch(await readFile(path.join(root, 'dist/app.js'), 'utf8'), /spectator\.(js|css)/);
    for (const name of ['spectator.js', 'spectator.css', 'live-timeline.js']) {
      await assert.rejects(readFile(path.join(root, 'dist', name)), { code: 'ENOENT' });
    }
    assert.equal(JSON.parse(await readFile(path.join(root, 'dist/build-info.json'))).commit, 'a'.repeat(40));
    await assert.rejects(readFile(path.join(root, 'dist/runs/private.json')), { code: 'ENOENT' });
    await writeFile(path.join(root, 'dist/unexpected.json'), 'private evidence');
    assert.throws(build, /Unexpected build output/);
    await rm(path.join(root, 'dist/unexpected.json'));
    await symlink(path.join(root, 'runs/private.json'), path.join(root, 'web/fonts/private'));
    assert.throws(build, /Linked public asset/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
