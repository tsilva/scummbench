import { publishReplay, replayTransport } from '../src/replay-upload.js';

try {
  const args = process.argv.slice(2);
  if (args.length !== 1) throw new Error('Expected one package');
  const send = replayTransport();
  if (args[0] === '--check') {
    const result = await send('HEAD', 'replays/catalog.json');
    if (![200, 404].includes(result.status)) throw new Error('Probe failed');
    console.log('Replay catalog probe succeeded.');
  } else {
    if (!args[0].endsWith('.scummreplay')) throw new Error('Invalid package');
    console.log(JSON.stringify(await publishReplay(args[0], send)));
  }
} catch {
  console.error('Replay publication failed. Check the dedicated replay route, package integrity and snapshot order. The local package is unchanged.');
  process.exitCode = 1;
}
