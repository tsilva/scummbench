import { open } from 'node:fs/promises';
import path from 'node:path';
import { digest, requireThat, validateDecision } from './contracts.js';
import { createMeter } from './meter.js';
import { progressSeries, validateProgress } from './progress.js';

export function gameTask(game) {
  requireThat(typeof game === 'string' && game.length <= 120 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(game), 'Expected a ScummWEB game slug');
  const task = { schema_version: 1, id: game + '.full.v1', suite: 'full-game-v1', status: 'development',
    game, category: 'full-game', objective: 'Complete the game from the beginning.', track: 'closed-book',
    start: { kind: 'fresh_boot', skip_intro: false }, viewport: { width: 960, height: 720 },
    observation: { width: 651, height: 490 }, actions: ['click', 'move', 'key', 'drag', 'wait', 'wait_ticks', 'screenshot'],
    budgets: { decisions: 10000, primitive_actions: 100000, wall_ms: 43200000, startup_ms: 120000, response_ms: 120000 },
    evaluator: { kind: 'scummweb-native-win-v1' } };
  const source = Buffer.from(JSON.stringify(task, null, 2) + '\n');
  return { task, source, sha256: digest(source) };
}

// ScummWEB owns this append-only session journal. Read only new complete lines,
// even when a write straddles two polls. Never expose the journal to the agent.
export class NativeProgress {
  constructor(directory, session, game, revision, started) {
    requireThat(typeof session === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(session), 'Invalid session');
    this.file = path.join(directory, 'runtime', 'runs', session + '.jsonl');
    this.session = session;
    this.game = game;
    this.revision = revision;
    this.started = started;
    this.offset = 0;
    this.rows = [];
  }

  poll() {
    this.pending = (this.pending ?? Promise.resolve()).then(() => this.read());
    return this.pending;
  }

  async read() {
    if (this.rows.at(-1)?.progress.won) return;
    const file = await open(this.file, 'r');
    try {
      const { size } = await file.stat();
      requireThat(size >= this.offset && size - this.offset <= 16 * 1024 * 1024, 'Invalid journal size');
      if (size === this.offset) return;
      const buffer = Buffer.alloc(size - this.offset);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, this.offset);
      const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
      this.offset += end;
      for (const line of buffer.toString('utf8', 0, end).split('\n')) {
        if (!line) continue;
        const row = JSON.parse(line);
        if (row.type === 'launch') {
          requireThat(!this.launch && row.sessionId === this.session && row.game === this.game && row.mode === 'beginning'
            && Date.parse(row.timestamp) >= this.started && Date.parse(row.timestamp) <= Date.now()
            && row.sourceRevision?.commit_id === this.revision && row.sourceRevision.dirty === false, 'Unexpected game launch');
          this.launch = { timestamp: row.timestamp, game: row.game, mode: row.mode, session_id: row.sessionId, commit_id: this.revision };
        }
        if (row.type === 'progress-error') throw new Error('ScummWEB progress unavailable');
        if (row.type !== 'progress') continue;
        requireThat(this.launch && row.sessionId === this.session, 'Unexpected progress session');
        requireThat(Date.parse(this.launch.timestamp) <= Date.parse(row.timestamp), 'Progress before launch');
        const { state, game, total, completed, percent, won, map_revision } = row.progress;
        if (state !== 'tracked' && !this.rows.length) continue;
        const sample = { timestamp: row.timestamp, session_id: this.session,
          progress: { state, game, total, completed, percent, won, map_revision } };
        validateSample(sample, this.rows.at(-1), this.session, this.game, this.started, Date.now());
        this.rows.push(sample);
        if (won) break;
      }
    } finally { await file.close(); }
  }
}

function validateSample(row, previous, session, game, start, end) {
  const p = row.progress;
  requireThat(row.session_id === session && p.state === 'tracked' && p.game === game
    && Date.parse(row.timestamp) >= (previous ? Date.parse(previous.timestamp) : start) && Date.parse(row.timestamp) <= end
    && (!previous || (!previous.progress.won && p.total === previous.progress.total && p.map_revision === previous.progress.map_revision))
    && (previous || !p.won), 'Invalid game progress sequence');
  validateProgress(p, game);
}

// Pure grading boundary. The executor supplies portable, private evidence only.
export function gradeGame(task, manifest, events, evidence) {
  const { launch, samples, prices } = evidence;
  requireThat(Array.isArray(samples), 'Invalid native evidence');
  const start = Date.parse(manifest.started_at), end = Date.parse(manifest.finished_at);
  const deadline = Math.min(end, start + task.budgets.wall_ms);
  const meter = createMeter(prices);
  const charges = [], submissions = [];
  let pending = false, last = start, decision, after = 0;
  for (const event of events) {
    if (event.type === 'result') continue;
    const at = Date.parse(event.timestamp);
    requireThat(at >= last && at <= end, 'Invalid event order');
    last = at;
    if (event.type === 'agent_request') {
      requireThat(!pending && !samples[event.progress_samples - 1]?.progress.won && Number.isSafeInteger(event.progress_samples) && event.progress_samples > 0
        && event.progress_samples >= after && event.progress_samples <= samples.length
        && Date.parse(samples[event.progress_samples - 1].timestamp) <= at, 'Invalid request boundary');
      after = event.progress_samples;
      pending = true;
    }
    if (event.type === 'decision') {
      requireThat(pending, 'Unexpected decision');
      pending = false;
      decision = validateDecision(event.decision, task);
      const usd = meter.add(event.calls);
      requireThat(usd === event.cumulative_usd, 'Cost does not match usage');
      charges.push({ at, usd, after });
    }
    if (event.type === 'action_submission') {
      requireThat(decision?.type === 'act' && JSON.stringify(decision.actions) === JSON.stringify(event.actions),
        'Action submission differs from decision');
      decision = undefined;
      submissions.push({ timestamp: event.timestamp, count: event.actions.length, after });
    }
  }
  const model_usage = meter.summary(pending);
  const session = manifest.session_id;
  if (!samples.length) {
    requireThat(manifest.status === 'infrastructure_error' || !charges.length && manifest.status !== 'success', 'Missing native evidence');
    return { model_usage, progress: { percent: null, won: null, map_revision: null, points: [], reason: 'Missing native progress' } };
  }
  requireThat(session && launch.session_id === session && launch.mode === 'beginning' && launch.game === task.game
    && Date.parse(launch.timestamp) >= start && Date.parse(launch.timestamp) <= Date.parse(samples[0].timestamp)
    && launch.commit_id === manifest.backend.commit_id && manifest.backend.dirty === false
    && events.some(e => e.type === 'backend' && e.source_revision?.commit_id === launch.commit_id && e.source_revision.dirty === false)
    && events.some(e => e.type === 'session' && e.session_id === session && e.game === task.game), 'Invalid launch evidence');
  samples.forEach((row, i) => validateSample(row, samples[i - 1], session, task.game, start, deadline));
  let index = 0, usd = 0;
  const { points, progressRevision, completionActions } = progressSeries({ game: task.game, session,
    started: manifest.started_at, finished: manifest.finished_at, submissions, samples, totalActions: manifest.usage.submitted_actions,
    onMilestone(point, at, sampleIndex) {
      while (index < charges.length && charges[index].at <= at && charges[index].after <= sampleIndex) usd = charges[index++].usd;
      point.api_equivalent_usd = usd;
    } });
  const won = completionActions !== null;
  requireThat(won === (manifest.status === 'success') || (won && manifest.reason === 'process_cleanup_failed'
    && manifest.status === 'infrastructure_error'), 'Native ending mismatch');
  return { model_usage, progress: { percent: points.at(-1).progress, won, map_revision: progressRevision, points } };
}
