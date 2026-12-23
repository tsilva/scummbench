import { randomUUID } from 'node:crypto';
import { digest } from './contracts.js';
import { textResult } from './process.js';

const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const text = value => ({ type: 'text', text: JSON.stringify(value) });
const failure = error => ({ isError: true, content: [text({ error })] });
const keys = /^(?:[a-z0-9]|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|Enter|Escape|Space|Tab|Backspace|Delete|Home|End|PageUp|PageDown|Shift)$/;
const integer = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const fields = (args, names) => args && typeof args === 'object' && !Array.isArray(args)
  && Object.keys(args).every(key => names.includes(key));

export function playerCatalog() {
  const operations = ['start', 'status', 'close', 'reload'];
  return { tools: [
    { name: 'list_games', description: 'List installed games.', inputSchema: schema({}), annotations: { readOnlyHint: true } },
    { name: 'session', description: 'Start a local game with its prepared run_id to receive the first image. Close before changing games. Reload only while idle.',
      inputSchema: schema({ operation: { type: 'string', enum: operations }, game: { type: 'string' },
        run_id: { type: 'string' }, restart: { type: 'boolean' } }, ['operation']) },
    { name: 'act', description: '1–32 ordered tuples. ["m",x,y,mask?] moves then sets buttons, ["m",mask?] stays in place. Mask defaults to 0, left 1, right 2, middle 4. ["k",...keys] sets held keys, ["k"] releases. ["w",ms] advances 0–10000 game ms (20000 total). ["s"] captures a frame (max 8). State persists. Only requested images or unchanged markers return.',
      inputSchema: schema({ actions: { type: 'array', minItems: 1, maxItems: 32,
        items: { type: 'array', minItems: 1, maxItems: 9, items: { anyOf: [{ type: 'string' }, { type: 'integer' }] } } } }, ['actions']) }
  ] };
}

// Validate the complete batch before it can touch the game. ScummWEB owns
// input transitions and persists the held state across batches.
export function decodeActions(tuples, dimensions) {
  if (!Array.isArray(tuples) || !tuples.length || tuples.length > 32) throw Error('Expected 1–32 tuples');
  let shots = 0, wait = 0;
  return tuples.map((tuple, index) => {
    const invalid = () => { throw Error('Invalid action at index ' + index); };
    if (!Array.isArray(tuple)) invalid();
    const [op, ...args] = tuple;
    if (op === 's' && !args.length && ++shots <= 8) return { type: 'screenshot' };
    if (op === 'w' && args.length === 1 && integer(args[0], 10000) && (wait += args[0]) <= 20000)
      return { type: 'wait', ms: args[0] };
    if (op === 'm' && args.length <= 3) {
      const move = args.length >= 2;
      const buttons = args[move ? 2 : 0] ?? 0;
      if (args.includes(null) || !integer(buttons, 7) || (move && (!integer(args[0], dimensions.width - 1)
          || !integer(args[1], dimensions.height - 1)))) invalid();
      return { type: 'mouse', ...(move && { x: args[0], y: args[1] }), buttons };
    }
    if (op === 'k' && args.length <= 8) {
      const held = args.map(key => typeof key === 'string' && /^[A-Z]$/.test(key) ? key.toLowerCase() : key);
      if (held.some(key => typeof key !== 'string' || !keys.test(key)) || new Set(held).size !== held.length) invalid();
      return { type: 'keyboard', keys: held };
    }
    invalid();
  });
}

export function playerConnection() {
  let current, initial = false, previous;
  const catalog = playerCatalog();
  const operations = catalog.tools.find(tool => tool.name === 'session').inputSchema.properties.operation.enum;
  const pictures = (result, force = false) => result.content.filter(b => b.type === 'image').map(block => {
    const hash = digest(block.data);
    const same = previous === hash;
    previous = hash;
    return !force && same ? { type: 'text', text: 'unchanged' } : block;
  });
  async function call(name, args, dispatch, reload) {
    if (name === 'list_games' && fields(args, [])) {
      const result = await dispatch(name, args);
      return result.isError ? failure('Game catalog unavailable') : result;
    }
    if (name === 'act') {
      if (!fields(args, ['actions'])) return failure('Expected actions only');
      if (current?.phase !== 'ready') return failure('Start a game and wait for ready');
      let actions;
      try { actions = decodeActions(args.actions, current.dimensions); }
      catch (error) { return failure(error.message); }
      const result = await dispatch('act', { actions, session_id: current.sessionId, request_id: randomUUID() });
      if (result.isError) {
        previous = undefined;
        return { isError: true, content: [text({ error: 'Batch failed. Check session status and capture before further input.' }),
          ...result.content.filter(block => block.type === 'image')] };
      }
      if (result.content[0]?.text === JSON.stringify({ phase: 'ended' })) {
        current.phase = 'ended';
        return { content: [text({ phase: 'ended' }), ...pictures(result)] };
      }
      const content = pictures(result, actions.length === 1 && actions[0].type === 'screenshot');
      if (content.length !== actions.filter(a => a.type === 'screenshot').length) {
        previous = undefined;
        return { isError: true, content: [text({ error: 'Incomplete capture. Check the game before further input.' }), ...content] };
      }
      return { content };
    }
    if (name !== 'session' || !operations.includes(args?.operation))
      return failure('Unsupported tool or session operation');
    const op = args.operation;
    const allowed = op === 'start' ? ['game', 'run_id', 'restart'] : [];
    if (!fields(args, ['operation', ...allowed])) return failure('Invalid session fields');
    if (op === 'reload') {
      await reload();
      current = undefined; previous = undefined; initial = false;
    }
    if (op === 'start' || op === 'close') {
      if (op === 'start' && ((args.game !== undefined && (typeof args.game !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(args.game)))
        || (args.restart !== undefined && typeof args.restart !== 'boolean')
        || (args.run_id !== undefined && (typeof args.run_id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(args.run_id)))))
        return failure('Invalid game, restart or run_id');
      if (op === 'start' && current?.sessionId && (args.run_id && args.run_id !== current.runId
        || args.game && args.game !== current.game)) return failure('Close the current session first');
      current = previous = undefined;
      const launch = await dispatch('session', args);
      if (launch.isError) return failure('Session change failed. Check the local edition and clean Git checkout.');
      initial = op === 'start';
      if (!initial) return { content: [text({ phase: 'idle' })] };
    }
    const response = await dispatch('status', {});
    if (response.isError) { current = undefined; return failure('Status unavailable'); }
    const status = textResult(response);
    if (!status.scummbench?.mediated || status.scummbench.results_owner !== 'scummbench') {
      current = undefined;
      return failure('Missing ScummBench mediation');
    }
    current = status;
    const { phase, sessionId, runId, game, dimensions, scummbench, dataDir, serverPid,
      instanceId, mcp_runtime, viewerOpen } = status;
    const sourceRevision = { ...status.sourceRevision };
    delete sourceRevision.mcp_tools;
    delete sourceRevision.mcp_version;
    scummbench.tools = catalog.tools.map(tool => tool.name);
    const content = [text({ phase, sessionId, runId, game, dimensions, sourceRevision, scummbench, dataDir, serverPid,
      instanceId, mcp_runtime, viewerOpen, runtime: 'headless' })];
    if (initial && phase === 'ready') {
      const captured = await dispatch('observe', {});
      if (captured.isError || !captured.content.some(b => b.type === 'image')) return failure('Initial capture failed. Check status.');
      content.push(...pictures(captured, true));
      initial = false;
    }
    return { content, isError: phase === 'error' };
  }
  return { catalog, call };
}
