import { cp, mkdir, readFile, writeFile, lstat, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { siteFonts } from './site-fonts.js';
import { siteArtwork } from './site-artwork.js';
import { validateResults } from '../web/results-model.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'dist');
const data = validateResults(JSON.parse(await readFile(path.join(root, 'web/results.json'), 'utf8')));
if (data.publication?.mode !== 'snapshot') throw new Error('Export a verified public results snapshot before building.');
const files = ['library.js', 'library-query.js', 'catalog.js', 'library.css', 'replays.html', 'replays.js', 'stream.js', 'replays.css', 'replay-model.js', 'watch.js', 'watch.css',
  'action-overlay.js', 'index.html', 'styles.css', 'app.js', 'chart.js', 'results-model.js', 'live-results.js', 'sample-data.js', 'results.json', 'favicon.png', 'fonts'];
async function inventory(directory, prefix = '') {
  const result = [];
  for (const name of await readdir(directory)) {
    const relative = prefix + name, info = await lstat(path.join(directory, name));
    if (info.isSymbolicLink()) throw new Error('Linked public asset');
    if (info.isDirectory()) result.push(...await inventory(path.join(directory, name), relative + '/'));
    else if (info.isFile()) result.push(relative);
    else throw new Error('Unsupported public asset');
  }
  return result;
}
const allowed = new Set(['build-info.json']);
for (const name of files) {
  const info = await lstat(path.join(root, 'web', name));
  if (info.isSymbolicLink()) throw new Error('Linked public asset');
  for (const relative of info.isDirectory() ? await inventory(path.join(root, 'web', name), name + '/') : [name]) allowed.add(relative);
}
try { if ((await lstat(output)).isSymbolicLink()) throw new Error('Linked build output'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
await mkdir(output, { recursive: true });
if ((await inventory(output)).some(name => !allowed.has(name))) throw new Error('Unexpected build output; clean it before publishing.');
for (const name of files) await cp(path.join(root, 'web', name), path.join(output, name), { recursive: true });
// The shared CDN policy publishes a closed graph rooted at app.js and styles.css.
// Keep the replay page's standalone modules available on the same origin. Append
// the library factory so existing instrumented app lines retain their positions.
const read = name => readFile(path.join(output, name), 'utf8');
const write = (name, value) => writeFile(path.join(output, name), value);
const [app, catalog, model, query, source] = await Promise.all(['app.js', 'catalog.js', 'replay-model.js', 'library-query.js', 'library.js'].map(read));
const [withArtwork, fonts] = await Promise.all([siteArtwork(), siteFonts()]);
const library = withArtwork(source);
await write('library.js', library);
const entry = app.replace(/^import\s+\{[^}]+\}\s+from\s+['"]\.\/library\.js['"];?$/m,
  'const { local: isLocal, gameHeader, gameUrl, mountLibrary, recordings } = createLibrary();');
if (entry === app) throw new Error('Missing library entry');
const declarations = source => source.replace(/^export /gm, '');
const ui = declarations(library).replace(/^import .* from '\.\/(?:catalog|replay-model|library-query)\.js';$/gm, '');
await write('app.js', `${entry}
function createLibrary() {
${declarations(catalog)}
${declarations(model)}
${declarations(query)}
${ui}
return { local, gameHeader, gameUrl, mountLibrary, recordings };
}
`);
await write('styles.css', await read('styles.css') + '\n' + await read('library.css'));
for (const name of ['index.html', 'replays.html']) {
  await write(name, (await read(name)).replace('  <link rel="stylesheet" href="./library.css">\n', ''));
}
// Only Inter is a standalone font in the registered CDN bundle. Keep the
// display subsets in the document so they ship atomically with the library.
await write('fonts/inter-variable.woff2', fonts.get('/fonts/inter-variable.woff2'));
let html = await read('index.html');
for (const [url, bytes] of fonts) {
  if (url.startsWith('/fonts/space-grotesk')) {
    if (!html.includes('.' + url)) throw new Error('Unlinked display font ' + url);
    html = html.replace('.' + url, 'data:font/woff2;base64,' + bytes.toString('base64'));
  }
}
await write('index.html', html);
const commit = process.env.VERCEL_GIT_COMMIT_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Missing source commit identity');
// The standalone replay page and its imports need one release identity.
// A previous validator can reject a newly published stream before playback.
const viewer = await read('replays.html');
await write('replays.html', viewer.replace(/(src|href)="(\.\/replays\.(?:js|css))"/g, `$1="$2?v=${commit}"`));
for (const name of ['replays.js', 'stream.js', 'library.js', 'action-overlay.js']) {
  const script = await read(name);
  await write(name, script.replace(/(from ['"]\.\/[\w-]+\.js)(['"])/g, `$1?v=${commit}$2`));
}
await writeFile(path.join(output, 'build-info.json'), JSON.stringify({ commit, results_revision: data.revision, records: data.diagnostics.discovered }) + '\n');
console.log(`Built results page with ${data.diagnostics.discovered} published records.`);
