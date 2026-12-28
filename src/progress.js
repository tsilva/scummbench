const HASH = /^[a-f0-9]{64}$/;
const time = value => { const result = Date.parse(value); if (!Number.isFinite(result)) throw new Error('Invalid timestamp'); return result; };
const number = value => Number.isSafeInteger(value) && value >= 0;

export function validateProgress(p, game) {
  if (p.game !== game || !HASH.test(p.map_revision ?? '')
      || !Number.isFinite(p.percent) || p.percent < 0 || p.percent > 100 || typeof p.won !== 'boolean'
      || !Number.isSafeInteger(p.total) || p.total < 1 || p.total > 100 || !number(p.completed) || p.completed > p.total
      || p.percent !== (p.won ? 100 : Math.floor(p.completed * 100 / p.total + .5))) throw new Error('invalid_progress');
  if (p.percent === 100 && !p.won) throw new Error('unverified_ending');
}

export function progressSeries({ game, session, started, finished, submissions, samples, totalActions, onMilestone }) {
  if (!number(totalActions)) throw new Error('invalid_evidence');
  const start = time(started), end = time(finished);
  if (end < start) throw new Error('invalid_evidence');
  const requests = submissions.map(item => ({ at: time(item.timestamp), count: item.count, after: item.after ?? 0 }));
  if (requests.some((item, index) => !number(item.count) || item.at < start || item.at > end
      || (index > 0 && item.at < requests[index - 1].at))
    || requests.reduce((sum, item) => sum + item.count, 0) !== totalActions) throw new Error('action_count_mismatch');
  const accepted = samples.filter(row => row.progress?.state === 'tracked');
  if (!accepted.length) throw new Error('missing_progress');
  if (accepted.some((row, index) => index > 0 && time(row.timestamp) < time(accepted[index - 1].timestamp))) throw new Error('invalid_evidence');
  const revisions = new Set(accepted.map(row => row.progress.map_revision));
  if (revisions.size !== 1 || !HASH.test([...revisions][0] ?? '')) throw new Error('mixed_or_missing_progress_revision');
  let highest = -1, index = 0, actions = 0, completionActions = null;
  const points = [];
  for (const [sampleIndex, row] of accepted.entries()) {
    const p = row.progress, at = time(row.timestamp);
    if (at < start || at > end || (row.session_id && row.session_id !== session)) throw new Error('invalid_progress');
    validateProgress(p, game);
    // If host timestamps tie, an already observed sample precedes the next decision.
    while (index < requests.length && requests[index].at <= at && requests[index].after <= sampleIndex) {
      actions += requests[index++].count;
    }
    if (p.percent > highest) {
      const point = { actions, progress: p.percent };
      onMilestone?.(point, at, sampleIndex);
      points.push(point); highest = p.percent;
    }
    if (p.won) { completionActions = actions; break; }
  }
  if (!points.length) throw new Error('missing_progress');
  return { points, progressRevision: [...revisions][0], completionActions };
}

// Both provisional snapshots and finalized results use the same timeline.
// A charge after the latest milestone belongs in the total, not that milestone.
export function pricedSeries(options, charges, initial = charges?.length ? 0 : null) {
  let index = 0;
  return progressSeries({ ...options, onMilestone(point, at, sampleIndex) {
    if (!charges) return;
    while (index < charges.length && charges[index].at <= at && (charges[index].after ?? 0) <= sampleIndex) index++;
    point.api_equivalent_usd = index ? charges[index - 1].usd : initial;
    if (options.onMilestone) {
      const tokens = index ? charges[index - 1].tokens : charges.length ? 0 : null;
      options.onMilestone(point, at, sampleIndex, tokens);
    }
  } });
}
