import { siteFonts } from './site-fonts.js';
import { siteArtwork } from './site-artwork.js';
import path from 'node:path';
import { startDashboard } from '../src/dashboard.js';

const args = process.argv.slice(2).filter(value => value !== '--');
let port = 0, host = '127.0.0.1', runsDirectory, registryDirectory;
for (let index = 0; index < args.length; index++) {
  const flag = args[index], value = args[++index];
  if (flag === '--port' && (value === 'auto' || /^\d+$/.test(value ?? ''))) port = value === 'auto' ? 0 : Number(value);
  else if (flag === '--host' && value) host = value;
  else if (flag === '--runs' && value) runsDirectory = path.resolve(value);
  else if (flag === '--registry' && value) registryDirectory = path.resolve(value);
  else throw new Error('Use --port auto (or a numeric port) and an optional loopback --host.');
}
if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port.');
const [fonts, withArtwork] = await Promise.all([
  siteFonts().catch(error => console.warn('Using offline font fallback.', error.message)),
  siteArtwork().catch(error => console.warn('Running without artwork previews.', error.message)),
]);
startDashboard({ host, port, runsDirectory, registryDirectory, fonts, withArtwork });
