import { rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { spectator, actionFeed } from './spectator.js';
import { recording } from './recording.js';
import { totalTokens } from './meter.js';
import { pricedSeries } from './progress.js';

// One private, replaceable snapshot per attempt. No raw tools, prompts, paths,
// player input or native data are part of the display projection.
export function liveRun(directory, identity, readSamples) {
  const file = path.join(directory, 'live.json');
  const temp = path.join(directory, '.live-' + randomUUID());
  const submissions = [], charges = [];
  let actions = 0, after = 0, pending, stopped = false;
  const recorder = process.env.SCUMMBENCH_RECORD === '0' ? null : recording(directory, identity);
  const activity = actionFeed(recorder), channel = spectator(identity, activity.recent, recorder, activity.sample);
  function record(event, request) {
    activity.finish(event, request);
    const { timestamp, type } = event;
    if (type === 'agent_request') after = event.progress_samples;
    if (type === 'model_usage' || type === 'decision') {
      recorder?.usage(event);
      let tokens = charges.length ? charges.at(-1).tokens : 0;
      if (!Array.isArray(event.calls)) tokens = null;
      else for (const call of event.calls) {
        const delta = totalTokens(call);
        tokens = tokens == null || delta == null ? null : tokens + delta;
      }
      charges.push({ at: Date.parse(timestamp), usd: event.cumulative_usd, after, tokens });
    }
    const items = type === 'action_submission' ? event.actions
      : type === 'mcp_request' && event.params?.name === 'act' ? event.params.arguments?.actions : null;
    if (Array.isArray(items)) {
      activity.submit(items, actions, timestamp, request, submissions.length + 1,
        event.request_id ?? event.params?.arguments?.request_id);
      actions += items.length;
      submissions.push({ timestamp, count: items.length, after });
    }
  }
  async function publish() {
    let series;
    const points = [];
    try {
      const { samples, session } = await readSamples();
      series = pricedSeries({ game: identity.game, session, started: identity.started_at,
        finished: new Date().toISOString(), submissions, samples, totalActions: actions,
        onMilestone: (point, at, _index, tokens) => {
          point.tokens = tokens;
          points.push({ ...point, at });
        } }, charges);
      recorder?.milestones(points);
    } catch { /* Missing or inconsistent native evidence cannot establish progress. */ }
    if (stopped) return;
    const snapshot = { ...identity, actions, tokens: charges.at(-1)?.tokens ?? null, api_equivalent_usd: charges.at(-1)?.usd ?? null,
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
  return { record, refresh, setViewer: channel.setViewer, async stop() {
    stopped = true;
    clearInterval(timer);
    await pending;
    await publish().catch(() => {});
    await Promise.all([channel.stop(), recorder?.stop()]);
    await rm(file, { force: true }).catch(() => {});
  } };
}
