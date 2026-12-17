import { rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pricedSeries } from './progress.js';

// One private, replaceable snapshot per attempt. No raw tools, prompts, paths,
// player input or native data are part of the display projection.
export function liveRun(directory, identity, readSamples) {
  const file = path.join(directory, 'live.json');
  const temp = path.join(directory, '.live-' + randomUUID());
  const submissions = [], charges = [];
  let actions = 0, after = 0, pending, stopped = false;
  function record(event) {
    const { timestamp, type } = event;
    if (type === 'agent_request') after = event.progress_samples;
    if (type === 'model_usage' || type === 'decision') {
      charges.push({ at: Date.parse(timestamp), usd: event.cumulative_usd, after });
    }
    const items = type === 'action_submission' ? event.actions
      : type === 'mcp_request' && event.params?.name === 'act' ? event.params.arguments?.actions : null;
    if (Array.isArray(items)) {
      actions += items.length;
      submissions.push({ timestamp, count: items.length, after });
    }
  }
  async function publish() {
    let series;
    try {
      const { samples, session } = await readSamples();
      series = pricedSeries({ game: identity.game, session, started: identity.started_at,
        finished: new Date().toISOString(), submissions, samples, totalActions: actions }, charges);
    } catch { /* Missing or inconsistent native evidence cannot establish progress. */ }
    if (stopped) return;
    const snapshot = { ...identity, actions, api_equivalent_usd: charges.at(-1)?.usd ?? null,
      progress_revision: series?.progressRevision ?? null,
      // Reserve completed outcomes and 100% for the independent final reader.
      points: series?.points.filter(point => point.progress < 100) ?? [] };
    await writeFile(temp, JSON.stringify(snapshot) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  }
  // An idle game still advances in ScummWEB. Refresh its heartbeat even when
  // the agent is waiting. Snapshot I/O must never interrupt a gameplay request.
  function refresh() {
    if (stopped || pending) return pending;
    pending = publish().catch(() => rm(temp, { force: true }).catch(() => {}))
      .finally(() => { pending = undefined; });
    return pending;
  }
  const timer = setInterval(refresh, 2000);
  timer.unref();
  refresh();
  return { record, refresh, async stop() {
    stopped = true;
    clearInterval(timer);
    await pending;
    await rm(file, { force: true }).catch(() => {});
  } };
}
