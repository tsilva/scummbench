import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, writeFile } from 'node:fs/promises';
import { journalRows } from './recovery.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Only the stdio launcher may opt in. ScummWEB reads and validates the
// native state. These files never enter the player journal or tool results.
export async function startTrial({ directory, dataDir, condition, sessionId, game, target, sourceRevision, resume = false }) {
  const { RunEvaluation, evaluationReporter } = await import(pathToFileURL(path.join(directory, 'agent-backbone/src/evaluation.js')));
  const evaluation = new RunEvaluation({ condition });
  const runs = path.join(dataDir, 'runs');
  await mkdir(runs, { recursive: true, mode: 0o700 });
  const journal = (type, fields) => appendFile(path.join(runs, sessionId + '.jsonl'),
    JSON.stringify({ timestamp: new Date().toISOString(), type, sessionId, ...fields }) + '\n', { mode: 0o600 });
  const reporter = await evaluationReporter(path.join(dataDir, 'variables.jsonl'), path.join(dataDir, 'result.json'), { resume });
  let count = 0, pending, written = false, terminalFrame, launchedAt;
  const reopenedAt = Date.now();
  const telemetry = [];
  evaluation.on('telemetry', event => telemetry.push(event));
  async function terminal(result) {
    // The replacement evaluator's monotonic timer starts in this process.
    // Include the time since the original launch, including downtime.
    const elapsed = launchedAt !== undefined && Number.isFinite(result.elapsed_ms)
      ? result.elapsed_ms + Math.max(0, reopenedAt - launchedAt) : result.elapsed_ms;
    await reporter.finish({ ...result, elapsed_ms: elapsed, session_id: sessionId, game,
      source_revision: sourceRevision, action_sequences: count, terminal_tick: terminalFrame?.tick });
    written = true;
  }
  async function incomplete() {
    if (written || !terminalFrame) return;
    const { success, event, ...native_match } = evaluation.result;
    await terminal({ event: 'failure', success: false, reason: 'incomplete_evidence', native_match });
  }
  try {
    if (resume) {
      const file = await open(path.join(runs, sessionId + '.jsonl'), 'r+');
      try {
        for await (const { row } of journalRows(file)) {
          if (row.sessionId !== sessionId) throw Error('Trial identity changed');
          if (row.type === 'launch') {
            if (row.target !== target || row.game !== game || launchedAt !== undefined || !Number.isFinite(Date.parse(row.timestamp)))
              throw Error('Trial launch changed');
            launchedAt = Date.parse(row.timestamp);
          }
          if (row.type === 'action-start') {
            count++;
            pending = { requestId: row.requestId, actionId: row.actionId };
          } else if (row.type === 'action-finish') pending = undefined;
        }
        if (launchedAt === undefined) throw Error('Missing trial launch');
      } finally { await file.close(); }
    } else await journal('launch', { game, target, runtime: 'headless', mode: 'skip_intro', sourceRevision, directory });
  } catch (error) { await reporter.close(); throw error; }
  return {
    abandon: () => reporter.close(),
    async restored(log) {
      if (pending) {
        const receipt = JSON.parse((await log.recover()).content[0].text);
        await this.end(receipt.actions, receipt.completed, Boolean(receipt.error), receipt.stopped_ms);
      }
      resume = false;
    },
    get ended() { return Boolean(terminalFrame); },
    async sample(frame) {
      if (!frame.evaluation || frame.stop === undefined || (evaluation.requiresRoomTelemetry && !frame.evaluation.current))
        throw Error('Missing evaluation sample');
      if (frame.stop !== null && (typeof frame.stop?.interrupted !== 'boolean'
          || !Number.isSafeInteger(frame.stop.elapsed_ms) || frame.stop.elapsed_ms < 0))
        throw Error('Invalid terminal tick');
      await evaluation.accept(frame.evaluation);
      if (Boolean(frame.stop) !== Boolean(evaluation.result)) throw Error('Native stop and evaluation disagree');
      if (evaluation.result) terminalFrame = frame;
      for (const event of telemetry.splice(0)) if (!resume) await reporter.append(event);
    },
    // The gateway commits success only after the journal, recording, clock
    // and run manifest are complete. Detection alone is insufficient.
    async commit() {
      if (!terminalFrame || written) throw Error('No pending terminal frame');
      // The reporter appends its event before writing an optional image.
      // Save the PNG first so a failed capture cannot log a success.
      const screenshot = path.join(dataDir, 'result.json.png');
      await writeFile(screenshot, terminalFrame.png, { flag: 'wx', mode: 0o600, flush: true });
      await terminal({ ...evaluation.result, screenshot });
    },
    incomplete,
    async begin(requestId, actions) {
      pending = { requestId, actionId: randomUUID() };
      await journal('action-start', { ...pending, total: actions.length, inputs: actions });
      count++;
    },
    async end(actions, delivered, failed, stoppedMs) {
      const steps = actions.slice(0, delivered).map(({ type }, index) =>
        ({ index, type, state: type === 'screenshot' ? 'captured' : 'delivered' }));
      if (stoppedMs != null) steps.push({ index: delivered, type: actions[delivered].type,
        state: 'stopped', elapsed_ms: stoppedMs });
      await journal('action-finish', { ...pending, steps, state: failed ? 'failed' : evaluation.result ? 'stopped' : 'completed' });
    },
    async close() {
      try {
        if (!written && terminalFrame) await incomplete();
        else if (!written) {
          evaluation.fail(Error('Trial ended without a verified endpoint'));
          await terminal(evaluation.result?.success === false ? evaluation.result :
            { event: 'failure', success: false, reason: 'evaluation_error', error: 'Unverified native evaluation' });
        }
      } finally { await reporter.close(); }
    }
  };
}
