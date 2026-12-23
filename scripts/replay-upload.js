import { initializeCatalog, publishReplay, replayTransport } from '../src/replay-upload.js';

try {
  const args = process.argv.slice(2);
  const send = replayTransport();
  if (args.length === 1 && args[0] === '--check') {
    const result = await send('HEAD', 'replays/catalog.json');
    if (![200, 404].includes(result.status)) throw new Error('Probe failed');
    console.log(JSON.stringify({ ok: true, read_only: true, credential_mode: 'public-placeholder' }));
  } else if (args.length === 1 && args[0] === '--init-catalog') {
    console.log(JSON.stringify(await initializeCatalog(send)));
  } else {
    const file = args.length === 2 && args[0] === '--file' ? args[1] : args.length === 1 && args[0];
    if (!file || !file.endsWith('.scummreplay')) throw new Error('Expected one package');
    console.log(JSON.stringify(await publishReplay(file, send)));
  }
} catch {
  console.error('Replay publication failed. Check the dedicated replay route, package integrity and snapshot order. The local package is unchanged.');
  process.exitCode = 1;
}
