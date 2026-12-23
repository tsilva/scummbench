// Local compatibility check. Use the same public stdio player, edition and
// private recording as ordinary MCP. No player, scoring or results publishing.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { McpClient, textResult } from '../src/process.js';
import { root } from '../src/contracts.js';
import { headlessTimeline } from '../src/headless-replay.js';
import targets from '../src/headless-targets.json' with { type: 'json' };

const [web, games, output, ...subset] = process.argv.slice(2);
assert([web, games, output].every(p => p && path.isAbsolute(p)), 'Use absolute ScummWEB, games and new private output paths');
await mkdir(output, { mode: 0o700 });
const client = new McpClient(process.execPath, [path.join(root, 'src/cli.js'), 'mcp', '--scummweb', web, '--games', games,
  '--data-dir', path.join(output, 'profile')], { env: { SCUMMBENCH_RUNS_DIR: output } });
const call = (name, args) => client.call(name, args);
const session = (operation, rest) => call('session', { operation, ...rest });
const read = async file => JSON.parse(await readFile(file));
// Recheck each private recording with ScummWEB, separately from the player.
const { createHeadlessPool } = await import(pathToFileURL(path.join(web, 'agent-backbone/src/headless.js')));
const verifier = await createHeadlessPool(games);

// Check actual colors, including the palette, in ScummWEB's unfiltered PNGs.
function visible(block) {
  const png = Buffer.from(block.data, 'base64');
  const width = png.readUInt32BE(16);
  const colors = png.indexOf('PLTE') + 4;
  const offset = png.indexOf('IDAT');
  const rows = inflateSync(png.subarray(offset + 4, offset + 4 + png.readUInt32BE(offset - 4)));
  const stride = png[25] === 3 ? 1 : 3;
  let first;
  for (let i = 0; i < rows.length;) {
    assert.equal(rows[i++], 0);
    for (let j = 0; j < width; j++, i += stride) {
      const pixel = stride === 1 ? png.readUIntBE(colors + 3 * rows[i], 3) : rows.readUIntBE(i, 3);
      first ??= pixel;
      if (pixel !== first) return true;
    }
  }
  return false;
}

async function check(target) {
  const run_id = randomUUID();
  const game = targets[target];
  const start = await session('start', { run_id, game });
  assert(!start.isError, 'Failed to start');
  const status = textResult(start);
  const { width, height } = status.dimensions;
  assert(status.scummbench.mediated && status.inputVersion === 2 && status.game === game && status.runId === run_id);
  assert.equal(start.content[1].type, 'image');
  const firstVisible = visible(start.content[1]);
  const actions = [
    ['mm', 70, 60], ['s'], ['mc', 81, 72], ['mc', 86, 73, 'right'], ['mc', 91, 74, 'middle'],
    ['mc', 97, 75, 'double'], ['mc', 103, 76, 'long'], ['md', 104, 78, 130, 91],
    ['kp', ['Shift', 'ArrowUp'], 150], ['kt', 'a.'], ['w', 300]
  ];
  const act = async actions => {
    const result = await call('act', { actions });
    assert(!result.isError, result.content[0]?.text ?? 'Input failed');
    assert.equal(result.content.length, actions.filter(a => a[0] === 's').length + Number(actions.at(-1)[0] !== 's'));
    assert(result.content.every(b => b.type === 'image' || b.text === 'unchanged'));
    if (actions.length === 1 && actions[0][0] === 's') assert.equal(result.content[0].type, 'image');
    const recovered = await session('recover');
    assert.equal(textResult(recovered).completed, actions.length);
    assert.equal(recovered.content.length, result.content.length + 1);
    for (const [i, block] of result.content.entries()) {
      if (block.type === 'image') assert.deepEqual(recovered.content[i + 1], block);
    }
  };
  await act(actions);
  if (['zork1', 'zork2', 'zork3', 'hires1', 'hugo1-demo', 'hugo2-demo', 'hugo3-demo'].includes(target))
    await act([['kt', 'A!?\n']]);
  if (status.controls.length) await act(status.controls.map(name => ['kp', '@' + name]));
  if (status.menu) {
    await act([['mc', 92, 80, 'menu']]);
    assert.equal(textResult(await session('status')).menuOpen, true);
    await act([['mc', 108, 94]]);
    assert.equal(textResult(await session('status')).menuOpen, false);
  }
  await act([['s']]);
  const dir = status.scummbench.run_directory;
  assert(!(await session('close')).isError);
  const trace = await read(path.join(dir, 'recording.json'));
  const { usage } = await read(path.join(dir, 'mcp-run.json'));
  const held = new Set();
  const presses = [];
  for (const [, kind, code, down] of trace.commands) {
    if (kind === 'move') continue;
    const name = kind + code;
    if (down) { assert(!held.has(name)); held.add(name); presses.push(name); }
    else assert(held.delete(name));
  }
  assert.equal(held.size, 0);
  if (target === 'sword1-demo') assert.equal(presses.shift(), 'key41');
  if (status.menu)
    assert.equal(presses.at(-1), ['tony-demo', 'touche-demo', 'nippon-amiga'].includes(target) ? 'button3' : 'button1');
  assert.equal(presses.length, 11 + status.controls.length + Number(status.menu) + (status.controls.includes('submit') ? 7 : 0));
  assert.deepEqual(presses.slice(0, 11), ['button1','button3','button2','button1','button1','button1','button1',
    'key225','key82','key4','key55']);
  assert.equal(trace.input.error, null);
  const events = trace.input.events;
  assert(firstVisible, 'Blank opening frame');
  const arrow = events.find(e => e[1] === 1 && e[2] === 273);
  if (arrow) assert(arrow[4] & 4, 'Shift missing from ArrowUp chord');
  for (const kind of [1, 4, 6, 13, 20]) {
    const count = type => events.filter(e => e[1] === type).length;
    assert.equal(count(kind), count(kind + 1), 'Unbalanced event ' + kind);
  }
  const at = (type, x, y) => events.some(e => e[1] === type && Math.abs(e[6] - x) <= 1 && Math.abs(e[7] - y) <= 1);
  const mapped = ['myst-demo', 'pegasus-demo'].includes(target);
  if (target !== 'castlemaster-demo') assert(at(3, 70, 60), 'Hover position');
  assert(at(mapped ? 3 : 4, 81, 72) && at(mapped ? 3 : 5, 130, 91), 'Click or drag position');
  assert(at(target === 'pegasus-demo' ? 3 : target === 'neverhood-demo' ? 4 : 6, 86, 73), 'Right click');
  assert(at(13, 91, 74), 'Middle click');
  assert(events.filter(e => e[1] === (mapped ? 20 : 4)).length >= 5, 'Missing click');
  assert(events.some(e => e[1] === 1), 'No native keyboard input');
  if (status.controls.includes('submit')) {
    const text = events.filter(e => e[1] === 1 && e[3] && e[3] < 128).map(e => String.fromCharCode(e[3])).join('');
    assert(text.includes('a.A!?\r'), 'Typed text changed');
  }
  const trajectory = (await readFile(path.join(dir, 'trajectory.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const { frames } = headlessTimeline({ target, actions: usage.submitted_actions }, trace, trajectory);
  await verifier.verify(trace, frames);
  const types = [...new Set(events.map(e => e[1]))];
  return { target, width, height, types, events: events.length, controls: status.controls, menu: status.menu,
    frames: frames.length, replay: true, ...usage };
}

try {
  await client.connect();
  const games = textResult(await client.call('list_games')).games.map(g => g.slug);
  if (!subset.length) assert.equal(games.length, Object.keys(targets).length, 'Incomplete installed catalog');
  for (const target of subset.length ? subset : Object.keys(targets)) {
    try {
      assert(games.includes(targets[target]), 'Missing edition');
      console.log(JSON.stringify(await check(target)));
    } catch (error) {
      process.exitCode = 1;
      console.log(JSON.stringify({ target, error: error.message.slice(0, 250) }));
      await session('close').catch(() => {});
    }
  }
} finally { await client.close(); }
