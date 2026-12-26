import { randomUUID } from 'node:crypto';
import { observeTool, validObservation } from './observe.js';
import { digest } from './contracts.js';
import { textResult } from './process.js';

const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const text = value => ({ type: 'text', text: JSON.stringify(value) });
const failure = error => ({ isError: true, content: [text({ error })] });
const integer = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const fields = (args, names) => args && typeof args === 'object' && !Array.isArray(args)
  && Object.keys(args).every(key => names.includes(key));

export function playerCatalog() {
  const operations = ['start', 'status', 'recover', 'close', 'reload', 'resume'];
  return { tools: [
    { name: 'list_games', description: 'List installed games.', inputSchema: schema({}), annotations: { readOnlyHint: true } },
    { name: 'session', description: 'Start a local game with its prepared run_id to receive the first image. Close before changing games. Recover reads the latest or specified turn with gesture states and captures, without input. Status reports lastTurn and lastInputTurn. Resume an unfinished game with run_id and previous_session_id after disconnect. Inspect recovery and recover the last turn before sending new input. Reload only while idle.',
      inputSchema: schema({ operation: { type: 'string', enum: operations }, game: { type: 'string' },
        previous_session_id: { type: 'string', description: 'Original sessionId for resume only.' },
        turn: { type: 'integer', minimum: 1, maximum: 10000, description: 'Recover only.' }, run_id: { type: 'string' }, restart: { type: 'boolean' } }, ['operation']) },
    { name: 'act', description: '1–32 stateless gestures at screenshot pixels. ["mm",x,y] hover, ["mc",x,y,mode?] left/right/middle/double/long/menu, ["md",x1,y1,x2,y2,button?] drag, ["kp",key,ms?] press one key or chord array including advertised @aliases, ["kt",text] type ASCII (newline submits), ["w",ms] wait. Input releases automatically. Menu where supported then click icon or Escape. Each turn ends with a screenshot. It’s automatic unless ["s"] is last. Use ["s"] for intermediate views. Captures arrive in order. Duplicates return "unchanged". A lone ["s"] always returns an image. 8 explicit captures, 20 seconds total. With history, the trailing timing block gives turn_start_ms, ordered action_end_ms and now_ms.',
      inputSchema: schema({ actions: { type: 'array', minItems: 1, maxItems: 32,
        items: { type: 'array', minItems: 1, maxItems: 6, items: { anyOf: [{ type: 'string' }, { type: 'integer' },
          { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string' } }] } } } }, ['actions']) },
    observeTool
  ] };
}

// Shape checks belong to the gateway. ScummWEB resolves the selected
// edition's aliases and validates the complete timed plan before dispatch.
export function decodeActions(tuples, dimensions) {
  if (!Array.isArray(tuples) || !tuples.length || tuples.length > 32) throw Error('Expected 1–32 tuples');
  let shots = 0, wait = 0;
  const point = (x, y) => integer(x, dimensions.width - 1) && integer(y, dimensions.height - 1);
  const buttons = ['left', 'right', 'middle'];
  return tuples.map((tuple, index) => {
    const invalid = () => { throw Error('Invalid action at index ' + index); };
    if (!Array.isArray(tuple)) invalid();
    const [op, ...args] = tuple;
    const [x, y, mode = 'left'] = args;
    if (op === 's' && !args.length && ++shots <= 8) return { type: 'screenshot' };
    if (op === 'w' && args.length === 1 && integer(x, 10000) && (wait += x) <= 20000)
      return { type: 'wait', ms: x };
    if (op === 'mm' && args.length === 2 && point(x, y)) return { type: 'move', x, y };
    if (op === 'mc' && [2, 3].includes(args.length) && point(x, y)
      && [...buttons, 'double', 'long', 'menu'].includes(mode))
      return { type: 'click', x, y, mode, button: buttons.includes(mode) ? mode : 'left' };
    if (op === 'md' && [4, 5].includes(args.length) && point(x, y) && point(args[2], args[3])
      && (args.length === 4 || buttons.includes(args[4])))
      return { type: 'drag', from_x: x, from_y: y, x: args[2], y: args[3], button: args[4] ?? 'left' };
    if (op === 'kp' && (args.length === 1 || (args.length === 2 && integer(y, 10000) && y > 0))) {
      const keys = Array.isArray(x) ? x : [x];
      if (keys.length && keys.length <= 8 && keys.every(k => typeof k === 'string' && k.length && k.length <= 40)
        && new Set(keys.map(k => k.toLowerCase())).size === keys.length)
        return { type: 'key', keys, ...(y !== undefined && { hold_ms: y }) };
    }
    if (op === 'kt' && args.length === 1 && typeof x === 'string' && /^[\x20-\x7e\n\t]{1,256}$/.test(x))
      return { type: 'keyboard', text: x };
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
    if (name === 'observe') {
      if (current?.phase !== 'ready') return failure('Start a game and wait for ready');
      if (!validObservation(args)) return failure('Use at_ms or from_ms with optional to_ms, fps and format');
      return dispatch('observe', { session_id: current.sessionId, ...args });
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
        const report = result.gestureError;
        return { isError: true, content: [text(report ?? { error: 'Batch failed. Check session status and capture before further input.' }),
          ...result.content.filter(block => block.type === 'image')] };
      }
      if (result.content[0]?.text === JSON.stringify({ phase: 'ended' })) {
        current.phase = 'ended';
        return { content: [text({ phase: 'ended', timing: result.timing }), ...pictures(result)] };
      }
      const content = pictures(result, actions.length === 1 && actions[0].type === 'screenshot');
      if (content.length !== actions.filter(a => a.type === 'screenshot').length + Number(actions.at(-1).type !== 'screenshot')) {
        previous = undefined;
        return { isError: true, content: [text({ error: 'Incomplete capture. Check the game before further input.' }), ...content] };
      }
      if (result.timing) content.push(text(result.timing));
      return { content };
    }
    if (name !== 'session' || !operations.includes(args?.operation))
      return failure('Unsupported tool or session operation');
    const op = args.operation;
    const allowed = op === 'start' ? ['game', 'run_id', 'restart'] : op === 'recover' ? ['turn'] : op === 'resume' ? ['run_id', 'previous_session_id'] : [];
    if (!fields(args, ['operation', ...allowed])) return failure('Invalid session fields');
    if (op === 'recover') {
      if (!current?.sessionId || (args.turn !== undefined && (!integer(args.turn, 10000) || !args.turn)))
        return failure('Recover requires a live session and an optional positive turn');
      return dispatch('session', { operation: 'recover', session_id: current.sessionId, turn: args.turn });
    }
    if (op === 'resume') {
      if (current?.sessionId || ![args.run_id, args.previous_session_id].every(value =>
        typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)))
        return failure('Resume requires an idle connection and both original IDs');
      const restored = await dispatch('session', args);
      if (restored.isError) return failure('Could not verify the original session');
      previous = undefined;
    }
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
      const parameters = op === 'start' && current?.sessionId
        ? { ...args, game: args.game ?? current.game, run_id: args.run_id ?? current.runId } : args;
      const launch = await dispatch('session', parameters);
      if (op === 'close' && launch.recordingFailed) {
        current = previous = undefined;
        initial = false;
        return { isError: true, content: [text({ phase: 'idle', recording: 'failed',
          error: 'Session closed but recording failed. Check the Runs tab for details.' })] };
      }
      if (launch.isError) return failure('Session change failed. Check the local edition and clean Git checkout.');
      current = previous = undefined;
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
    if (current && current.sessionId !== status.sessionId) previous = undefined;
    current = status;
    const { phase, sessionId, runId, game, dimensions, scummbench, dataDir, serverPid,
      instanceId, mcp_runtime, viewerOpen } = status;
    const sourceRevision = { ...status.sourceRevision };
    delete sourceRevision.mcp_tools;
    delete sourceRevision.mcp_version;
    scummbench.tools = catalog.tools.map(tool => tool.name);
    const content = [text({ phase, sessionId, runId, game, dimensions, sourceRevision, scummbench, dataDir, serverPid,
      history: status.history, recovery: status.recovery, lastTurn: status.lastTurn, lastInputTurn: status.lastInputTurn, lastAction: status.lastAction,
      controls: status.controls, menu: status.menu, menuOpen: status.menuOpen, inputVersion: status.inputVersion,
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
