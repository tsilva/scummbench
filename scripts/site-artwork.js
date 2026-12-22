import { createHash } from 'node:crypto';
import { games } from '../web/catalog.js';

// Pin the public ScummWEB manifest alongside the catalog revision. Only tiny
// previews used by the catalog belong in the site bundle.
const revision = '9732e0b03ef7a32313010f6344e169d828941aa9';
const digest = 'fc17a1ab019557c0d3fef3affb6df97b353f805f49f0a50249ec30c5e99643bc';

export function catalogPreviews({ files, images }, catalog) {
  // Match ScummWEB's artworkPath lookup. A WebP fallback can have its
  // placeholder on the original image instead of the published file.
  const index = new Map(Object.values(files).map(file => [file.key, file]));
  for (const [name, image] of Object.entries(images)) {
    const fallback = files[image.fallback];
    if (fallback) index.set(fallback.key, files[name]);
  }
  const previews = {};
  for (const game of catalog) {
    for (const path of [game.hero, game.poster, ...(game.screenshots ?? []).map(shot => shot.src)]) {
      const file = index.get('artwork/' + path.split(/[?#]/, 1)[0]);
      if (!file?.placeholder || !file.width || !file.height) throw new Error('Missing ScummWEB preview for ' + path);
      previews[path] = { width: file.width, height: file.height, placeholder: file.placeholder };
    }
  }
  return previews;
}

export async function siteArtwork(request = fetch) {
  const response = await request(`https://raw.githubusercontent.com/tsilva/scummweb/${revision}/data/artwork-storage.json`,
    { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error('ScummWEB artwork manifest unavailable (HTTP ' + response.status + ')');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Unexpected artwork manifest bytes');
  const previews = JSON.stringify(catalogPreviews(JSON.parse(bytes), games));
  return source => {
    const marker = 'const artworkPreviews = {};';
    if (!source.includes(marker)) throw new Error('Missing artwork preview declaration');
    return source.replace(marker, () => 'const artworkPreviews = ' + previews + ';');
  };
}
