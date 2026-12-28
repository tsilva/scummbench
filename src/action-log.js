import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { boundedFile, digest, requireThat } from './contracts.js';
import { journalRows } from './recovery.js';
import { archiveContent } from './runner.js';

// The same fold works on the live stream and saved evidence. Transport
// requests, recoveries and model charges do not count as gameplay.
export function actionMetrics() {
  const totals = { submitted_turns: 0, submitted_actions: 0, decisions: 0, gestures: 0,
    stopped: 0, failed: 0, skipped: 0, unknown: 0, observations: 0 };
  return event => {
    if (event.type === 'submission') {
      totals.submitted_turns++;
      totals.submitted_actions += event.actions.length;
    } else if (event.type === 'outcome') {
      if (event.states.some(state => state === 'executed' || state === 'stopped')) totals.decisions++;
      for (const state of event.states) {
        if (state === 'executed') totals.gestures++;
        else if (['stopped', 'failed', 'skipped', 'unknown'].includes(state)) totals[state]++;
      }
      totals.observations += event.captures.length;
    } else if (event.type === 'view') totals.observations++;
    else if (event.type === 'clock') totals.game_ms = event.elapsed;
    return totals;
  };
}

// The private trajectory is the journal. Index byte ranges, never the images
// or the entire history. A submission precedes dispatch. Only the checkpoint
// following a gesture proves it belongs in a replacement engine.
export async function actionLog(directory, run, usage, live, resume = false) {
  const flags = resume ? constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW : 'ax+';
  const file = await open(path.join(directory, 'trajectory.jsonl'), flags, 0o600);
  const index = [];
  let position = 0, pending, lastInputTurn = 0;
  let update = actionMetrics(), chain = run.id, confirmed = 0, unknown, recovered;
  let identity, commands = createHash('sha256');
  let blocks = createHash('sha256'), blockCount = 0;
  function apply(event) {
    const proof = event.opening ?? event.proof;
    if (proof?.blocks) {
      for (const block of proof.blocks) blocks.update(block + '\n');
      blockCount += proof.blocks.length;
      run.recording_blocks = blockCount;
      run.recording_tick = proof.tick;
    }
    if (proof?.traceFailed) run.recording = 'degraded';
    const native = proof?.native;
    if (native) {
      identity ??= native.identity;
      requireThat(identity === native.identity, 'Engine identity changed');
      for (const command of native.commands) commands.update(JSON.stringify(command) + '\n');
    }
    const totals = update(event);
    Object.assign(usage, totals);
    Object.assign(run, { submitted: totals.submitted_actions, turns: totals.submitted_turns,
      actions: totals.gestures, decisions: totals.decisions, game_ms: totals.game_ms });
  }
  function proof(frame, overlay, advanced) {
    return { tick: frame.tick, sha256: digest(frame.png), overlay: overlay && digest(overlay.png),
      ...(advanced && frame.blocks?.length && { blocks: frame.blocks }),
      ...(advanced && frame.traceFailed && { traceFailed: true }),
      native: advanced ? frame.native : undefined, stop: frame.stop ?? undefined };
  }
  async function append(event) {
    chain = digest(chain + JSON.stringify(event));
    const bytes = Buffer.from(JSON.stringify({ ...event, chain }) + '\n');
    await file.appendFile(bytes);
    await file.sync();
    const location = { position, length: bytes.length, hash: digest(bytes) };
    position += bytes.length;
    apply(event);
    return location;
  }
  async function read({ position, length, hash }) {
    const bytes = Buffer.alloc(length);
    const result = await file.read(bytes, 0, length, position);
    requireThat(result.bytesRead === length && digest(bytes) === hash, 'Changed action log');
    return JSON.parse(bytes);
  }
  async function checkpoint(frame, visible, states, stoppedMs, timing) {
    const [image] = await archiveContent([{ type: 'image', mimeType: 'image/png',
      data: Buffer.from(frame.png).toString('base64') }], directory);
    await append({ type: 'observation', tick: frame.tick, image,
      ...(!index.length && { fixture: frame.fixture, opening: proof(frame, null, true), pointer: frame.pointer }) });
    live.progress(frame.story);
    live.observe(visible.png, states, stoppedMs, timing);
  }
  async function submit(actions, startMs) {
    requireThat(!pending && index.length < 10000, 'Action log unavailable');
    const turn = index.length + 1, first = usage.submitted_actions + 1;
    const timestamp = new Date().toISOString();
    const submission = await append({ type: 'submission', turn, first, timestamp, actions });
    index.push({ submission });
    if (actions.some(a => a.type !== 'screenshot')) lastInputTurn = turn;
    pending = { turn, first, actions, completed: 0, startMs, ends: [] };
    return live.submit(actions, first - 1, turn, timestamp);
  }
  async function finish({ error, failure, ended, stoppedMs, shots, frame, visible }) {
    requireThat(pending, 'Missing submission');
    const { turn, actions, completed } = pending;
    // Only a known rejection or failed preview proves a gesture failed
    // cleanly. A worker may have stopped partway through the next gesture.
    const next = stoppedMs != null ? 'stopped' : failure ?? 'skipped';
    const states = actions.map((_, i) => i < completed ? 'executed' : i === completed ? next : 'skipped');
    if (next === 'unknown' && completed < actions.length) unknown = pending.first + completed;
    const captures = await archiveContent(shots, directory);
    const timing = frame.history && { ...frame.history, turn_start_ms: pending.startMs, action_end_ms: pending.ends };
    const outcome = { type: 'outcome', turn, states, captures, error, timing,
      ...(ended && { phase: 'ended' }), stopped_ms: stoppedMs, timestamp: new Date().toISOString() };
    index[turn - 1].outcome = await append(outcome);
    pending = undefined;
    await checkpoint(frame, visible, states, stoppedMs, timing);
    return { completed, timing };
  }
  // The same replay path handles a new gateway and a dead engine thread.
  // Rebuild all offsets and counters from disk. Never dispatch a gesture
  // solely because it appeared in a submission or an RPC log.
  async function replay(driver, reason) {
    const prior = position, priorChain = chain;
    chain = run.id;
    index.length = 0;
    position = lastInputTurn = confirmed = 0;
    pending = unknown = undefined;
    update = actionMetrics();
    commands = createHash('sha256');
    blocks = createHash('sha256');
    blockCount = 0;
    let opening = false, outcome, shots, stoppedMs;
    const check = ok => requireThat(ok, 'Replay mismatch');
    for await (const entry of journalRows(file)) {
      const { chain: expected, ...row } = entry.row;
      chain = digest(chain + JSON.stringify(row));
      check(chain === expected && entry.position === position);
      const location = { position, length: entry.bytes.length, hash: digest(entry.bytes) };
      position += location.length;
      if (!opening) {
        check(row.type === 'observation' && row.opening?.native?.identity && JSON.stringify(row.opening) === JSON.stringify(proof(driver.frame, null, true)));
        if (row.fixture) {
          const { version, host, args, index: files } = row.fixture;
          check(digest(JSON.stringify([version, host, args, files])) === row.opening.native.identity);
        }
        opening = true;
      } else if (row.type === 'submission') {
        check(!pending && !outcome && row.turn === index.length + 1 && row.first === usage.submitted_actions + 1
          && row.actions.length && row.actions.length <= 32 && row.turn <= 10000);
        pending = { ...row, completed: 0, startMs: driver.frame.history?.now_ms, ends: [] };
        index.push({ submission: location });
        if (row.actions.some(a => a.type !== 'screenshot')) lastInputTurn = row.turn;
        stoppedMs = undefined;
        shots = [];
        driver.plan(row.actions.map(({ duration, ...a }) => a));
        if (resume) live.submit(row.actions, row.first - 1, row.turn, row.timestamp);
      } else if (row.type === 'checkpoint') {
        check(pending && row.turn === pending.turn && row.n === pending.first + pending.completed && stoppedMs == null);
        const advanced = await driver.step(pending.completed, shots, pending.actions[pending.completed].duration);
        if (row.pointer) check(advanced && JSON.stringify(row.pointer) === JSON.stringify(driver.frame.pointer));
        check(JSON.stringify(row.proof) === JSON.stringify(proof(driver.frame, driver.overlay, advanced)));
        if (driver.frame.history) pending.ends.push(driver.frame.history.now_ms);
        if (driver.frame.stop?.interrupted) stoppedMs = driver.frame.stop.elapsed_ms;
        else { pending.completed++; confirmed = row.n; }
      } else if (row.type === 'outcome') {
        check(pending && row.turn === pending.turn && row.states.length === pending.actions.length
          && row.stopped_ms === stoppedMs && row.states.every((state, i) => i < pending.completed ? state === 'executed'
            : i > pending.completed ? state === 'skipped' : stoppedMs != null ? state === 'stopped'
              : ['unknown', 'failed', 'skipped'].includes(state)));
        if (row.timing) check(row.timing.turn_start_ms === pending.startMs &&
          row.timing.now_ms === driver.frame.history?.now_ms &&
          JSON.stringify(row.timing.action_end_ms) === JSON.stringify(pending.ends));
        if (row.states.includes('unknown')) unknown = pending.first + pending.completed;
        index[row.turn - 1].outcome = location;
        outcome = row;
        pending = undefined;
      } else check(['observation', 'view', 'restored'].includes(row.type) && !pending);
      if (row.type === 'observation') {
        check((outcome || !index.length) && row.tick === driver.frame.tick && row.image.sha256 === digest(driver.frame.png));
        if (resume) {
          live.progress(driver.frame.story);
          live.observe((driver.overlay ?? driver.frame).png, outcome?.states, outcome?.stopped_ms);
        }
        outcome = undefined;
      }
      apply(row);
    }
    check(opening && (!prior || (position === prior && chain === priorChain)));
    if (pending) {
      const { actions, completed } = pending;
      const ended = Boolean(driver.frame.stop);
      const partial = !ended && completed < actions.length;
      if (stoppedMs != null || (completed && actions[completed - 1].type !== 'screenshot'))
        shots.push(driver.picture());
      await finish({ shots, frame: driver.frame, visible: driver.overlay ?? driver.frame, stoppedMs, ended,
        ...(partial && { error: 'Interrupted input. Restored the confirmed prefix only.', failure: 'unknown' }) });
    } else if (outcome) {
      await checkpoint(driver.frame, driver.overlay ?? driver.frame, outcome.states, outcome.stopped_ms);
    }
    recovered = { reason, turn: index.length, restoredThrough: confirmed, tick: driver.frame.tick, lastUnknown: unknown };
    await append({ type: 'restored', ...recovered });
    resume = false;
  }
  async function recover(turn = index.length) {
    const entry = index[turn - 1];
    if (!entry?.outcome) return { isError: true, content: [{ type: 'text',
      text: JSON.stringify({ error: 'No recorded outcome for this turn' }) }] };
    const { first, actions } = await read(entry.submission);
    const { states, error, phase, captures, stopped_ms, timing } = await read(entry.outcome);
    const summary = { turn, first, actions: actions.map(({ duration, ...action }) => action),
      states, completed: states.filter(state => state === 'executed').length, stopped_ms, error, phase, timing };
    const content = [{ type: 'text', text: JSON.stringify(summary) }];
    for (const { sha256 } of captures) {
      const bytes = await boundedFile(path.join(directory, 'screenshots', sha256 + '.png'), 16 * 1024 * 1024);
      requireThat(digest(bytes) === sha256, 'Changed action capture');
      content.push({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') });
    }
    return { isError: Boolean(error), content };
  }
  return {
    status: () => ({ lastTurn: index.length, lastInputTurn, lastAction: usage.submitted_actions, recovery: recovered }),
    initial: frame => checkpoint(frame, frame),
    observe: () => append({ type: 'view' }),
    clock: elapsed => append({ type: 'clock', elapsed }),
    submit, finish, recover, replay,
    verifyRecording(recording) {
      requireThat(!recording.input?.error, 'Incomplete native recording');
      if (blockCount || recording.input?.version === 2) {
        const saved = recording.input.blocks;
        requireThat(Array.isArray(saved) && saved.length >= blockCount && saved.length <= blockCount + 1,
          'Missing recording blocks');
        const prefix = createHash('sha256');
        for (let i = 0; i < blockCount; i++) prefix.update(saved[i] + '\n');
        requireThat(prefix.digest('hex') === blocks.copy().digest('hex'), 'Changed recording blocks');
      }
      if (!identity) return;
      const actual = createHash('sha256');
      for (const command of recording.commands) actual.update(JSON.stringify(command) + '\n');
      requireThat(recording.input.identity === identity && actual.digest('hex') === commands.copy().digest('hex'),
        'Recording differs from the continuous native command log');
    },
    async confirm(frame, overlay, advanced) {
      requireThat(pending.completed < pending.actions.length, 'Unexpected gesture confirmation');
      const n = pending.first + pending.completed;
      await append({ type: 'checkpoint', turn: pending.turn, n, proof: proof(frame, overlay, advanced),
        ...(advanced && frame.pointer?.length && { pointer: frame.pointer }) });
      if (frame.history) pending.ends.push(frame.history.now_ms);
      if (!frame.stop?.interrupted) { pending.completed++; confirmed = n; }
    },
    get completed() { return pending.completed; },
    close: () => file.close(),
  };
}
