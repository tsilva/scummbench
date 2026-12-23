import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Only the stdio launcher may opt in. ScummWEB reads and validates the
// native state. These files never enter the player journal or tool results.
export async function startTrial({ directory, dataDir, condition, sessionId, game, target, sourceRevision }) {
  const { RunEvaluation, evaluationReporter } = await import(pathToFileURL(path.join(directory, 'agent-backbone/src/evaluation.js')));
  const evaluation = new RunEvaluation({ condition });
  const runs = path.join(dataDir, 'runs');
  await mkdir(runs, { recursive: true, mode: 0o700 });
  const journal = (type, fields) => appendFile(path.join(runs, sessionId + '.jsonl'),
    JSON.stringify({ timestamp: new Date().toISOString(), type, sessionId, ...fields }) + '\n', { mode: 0o600 });
  const reporter = await evaluationReporter(path.join(dataDir, 'variables.jsonl'), path.join(dataDir, 'result.json'));
  let count = 0, pending, written = false;
  const telemetry = [];
  evaluation.on('telemetry', event => telemetry.push(event));
  async function terminal(frame) {
    await reporter.finish({ ...evaluation.result, session_id: sessionId, game,
      source_revision: sourceRevision, action_sequences: count },
    frame && { mimeType: 'image/png', data: frame.png });
    written = true;
  }
  try {
    await journal('launch', { game, target, runtime: 'headless', mode: 'skip_intro', sourceRevision, directory });
  } catch (error) { await reporter.close(); throw error; }
  return {
    get ended() { return Boolean(evaluation.result); },
    async sample(frame) {
      if (!frame.evaluation || (evaluation.requiresRoomTelemetry && !frame.evaluation.current))
        throw Error('Missing evaluation sample');
      await evaluation.accept(frame.evaluation);
      for (const event of telemetry.splice(0)) await reporter.append(event);
      if (evaluation.result) await terminal(frame);
    },
    async begin(requestId, actions) {
      pending = { requestId, actionId: randomUUID() };
      await journal('action-start', { ...pending, total: actions.length, inputs: actions });
      count++;
    },
    async end(actions, delivered, failed) {
      const steps = actions.slice(0, delivered).map(({ type }, index) =>
        ({ index, type, state: type === 'screenshot' ? 'captured' : 'delivered' }));
      await journal('action-finish', { ...pending, steps, state: failed ? 'failed' : evaluation.result ? 'stopped' : 'completed' });
    },
    async close() {
      try {
        if (!written && !evaluation.result) {
          evaluation.fail(Error('Trial ended without a verified endpoint'));
          await terminal();
        }
      } finally { await reporter.close(); }
    }
  };
}
