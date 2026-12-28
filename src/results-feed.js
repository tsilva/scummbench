import { readFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { digest, root } from './contracts.js';
import { gameTask } from './full-game.js';
import { progressSeries, pricedSeries } from './progress.js';
import { createMeter, interactiveSummary, tokenBreakdown, totalTokens } from './meter.js';
import { verifyRun } from './runner.js';
import { validateResults } from '../web/results-model.js';

export { progressSeries };

const HASH = /^[a-f0-9]{64}$/, COMMIT = /^[a-f0-9]{40}$/;
const stable = value => JSON.stringify(value, (_, item) => item && !Array.isArray(item) && typeof item === 'object'
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const title = id => ({ 'flight-of-the-amazon-queen': 'Flight of the Amazon Queen', 'beneath-a-steel-sky': 'Beneath a Steel Sky' }[id]
  ?? id.split('-').map(word => word[0]?.toUpperCase() + word.slice(1)).join(' '));
const label = (value, fallback) => typeof value === 'string' && value.length > 0 && value.length <= 120 && !/[\x00-\x1f/\\]/.test(value) ? value : fallback;
const read = async file => {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024) throw new Error('Invalid result file');
  return readFile(file, 'utf8');
};
const json = async file => JSON.parse(await read(file));
const lines = async file => (await read(file)).split('\n').filter(Boolean).map(JSON.parse);

// Stop at a run boundary: never walk browser profiles, screenshots or symlinks.
export async function discover(directory, local, depth = 0, recordings = false) {
  let entries;
  try { if ((await lstat(directory)).isSymbolicLink()) return []; entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (entries.some(e => e.isFile() && e.name === 'result.json')) return [{ directory, kind: 'fixed' }];
  if (entries.some(e => e.isFile() && e.name === 'run.json')) {
    // Portable archives enter through their verified registration receipt.
    try {
      const manifest = await json(path.join(directory, 'run.json'));
      if (manifest.trajectory) return [];
    } catch { /* Let the per-source reader report corrupt manifests. */ }
    return [{ directory, kind: 'interactive' }];
  }
  if (local && entries.some(e => e.isFile() && e.name === 'live.json')) return [{ directory, kind: 'live' }];
  if (recordings && entries.some(e => e.isFile() && e.name === 'headless.json'))
    return [{ directory, kind: 'headless' }];
  if (recordings && entries.some(e => e.isFile() && e.name === 'summary.json'))
    return [{ directory, kind: 'batch' }];
  if (depth >= 4) return [];
  const found = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && !['runtime', 'screenshots'].includes(entry.name) && !entry.name.startsWith('.')) {
      found.push(...await discover(path.join(directory, entry.name), local, depth + 1, recordings));
    }
  }
  return found;
}

export function benchmarkVersion(source, series, identity) {
  const revisions = [identity.scummbench, identity.backend];
  // Dirty or unknown implementations cannot be presumed equivalent even when
  // their HEAD commits match. They get a stable, run-specific legacy group.
  const isolated = revisions.some(revision => !COMMIT.test(revision?.commit_id ?? '') || revision.dirty !== false)
    || !identity.edition || !identity.start || !identity.track || identity.track === 'unspecified';
  const version = { ...identity, progress: series.progressRevision, actions: 'submitted-records-v1', completion: 'native-won-v1' };
  if (isolated) version.isolated_run = source.id;
  const key = digest(stable(version));
  let starting = identity.start ?? 'Starting state unknown';
  if (starting.startsWith('{')) {
    const value = JSON.parse(starting);
    starting = value.kind === 'fresh_boot' ? 'Fresh start' : 'Recorded starting state';
  }
  return { id: key, label: `${isolated ? 'Legacy' : 'Benchmark'} · ${key.slice(0, 8)}`,
    context: `${source.category === 'short-task' ? 'Short task' : source.category === 'full-game' ? 'Full game' : 'Interactive play'} · ${starting}`,
    contract: {
      game_edition: identity.edition ?? 'Unknown; isolated run', start: starting,
      track: identity.track ?? 'Unknown; isolated run', progress_revision: series.progressRevision,
      action_revision: 'submitted-records-v1', completion_revision: 'native-won-v1',
      toolset_revision: digest(stable({ scummbench: identity.scummbench, backend: identity.backend, tools: identity.tools ?? null })),
      scummbench_revision: COMMIT.test(identity.scummbench?.commit_id ?? '') ? identity.scummbench.commit_id : 'Unknown; isolated run',
      mechanics_revision: COMMIT.test(identity.backend?.commit_id ?? '') ? identity.backend.commit_id : 'Unknown; isolated run',
      runtime_revision: COMMIT.test(identity.runtime ?? '') ? identity.runtime : 'Unknown; isolated run',
    }, identity_sha256: key, isolated };
}

async function shortTaskSeries(directory, manifest) {
  const events = await lines(path.join(directory, 'trajectory.jsonl'));
  const samples = await lines(path.join(directory, 'evaluation.jsonl'));
  const submissions = events.filter(event => event.type === 'action_submission').map(event => ({ timestamp: event.timestamp, count: event.actions.length }));
  return progressSeries({ game: manifest.game, session: manifest.session_id, started: manifest.started_at,
    finished: manifest.finished_at, totalActions: manifest.usage.submitted_actions, submissions,
    samples: samples.filter(row => row.timestamp && row.progress) });
}

function fixedVersion(source, series, manifest, task) {
  return benchmarkVersion(source, series, { kind: 'fixed_task', task: manifest.task_sha256, budgets: manifest.budgets,
    start: stable(task.start), track: manifest.track, category: manifest.category,
    viewport: task.viewport, observation: task.observation, controls: task.actions,
    runtime: manifest.backend.scummweb_revision_declared,
    scummbench: manifest.scummbench, backend: { commit_id: manifest.backend.commit_id, dirty: manifest.backend.dirty },
    edition: manifest.backend.served_assets_verified && manifest.backend.scummweb_revision_verified
      && COMMIT.test(manifest.backend.scummweb_revision_declared ?? '') && manifest.backend.asset_files_checked_locally?.length
      ? digest(stable(manifest.backend.asset_files_checked_locally)) : null });
}

export async function fixedResult(directory, { localCosts = false } = {}) {
  const milestones = [];
  const manifest = await verifyRun(directory, localCosts ? { onTokens: n => milestones.push(n) } : {});
  const task = await json(path.join(directory, 'task.json'));
  const full = task.category === 'full-game';
  if (full && !manifest.progress.points.length) throw new Error('missing_progress');
  // Keep the existing public projection unchanged. Only the local explorer
  // needs cumulative usage at each milestone. Keep individual calls private.
  const series = full ? {
    points: manifest.progress.points.map(({ actions, progress, api_equivalent_usd }, i) =>
      localCosts ? { actions, progress, api_equivalent_usd, tokens: milestones[i] } : { actions, progress }),
    progressRevision: manifest.progress.map_revision,
    completionActions: manifest.progress.won ? manifest.progress.points.at(-1).actions : null,
  } : await shortTaskSeries(directory, manifest);
  const source = { id: manifest.run_id, game: manifest.game, category: manifest.category };
  const version = fixedVersion(source, series, manifest, task);
  return { source, version, run: displayRun(source.id, label(manifest.agent.label, 'Agent'), manifest.finished_at,
    manifest.usage.submitted_actions, manifest.status === 'budget_exhausted' ? 'budget_exhausted'
      : manifest.status === 'infrastructure_error' ? 'infrastructure_error' : 'stopped', series,
    { ...(full && localCosts ? { tokens: totalTokens(manifest.model_usage),
      token_breakdown: tokenBreakdown(manifest.model_usage), api_equivalent_usd: manifest.model_usage.api_equivalent_usd } : {}),
      task_succeeded: manifest.status === 'success', category: manifest.category, recorded_outcome: manifest.status }) };
}

function displayRun(id, name, finished, actions, outcome, series, extras = {}) {
  return { id, label: name, date: new Date(finished).toISOString().slice(0, 10), finished_at: new Date(finished).toISOString(), actions,
    outcome: series.completionActions !== null ? 'completed' : outcome,
    completion_verified: series.completionActions !== null, completion_actions: series.completionActions,
    points: series.points, ...extras };
}

function interactiveVersion(source, series, manifest, mode) {
  const named = manifest.category === 'full-game';
  const start = mode === 'continue' ? 'Continued save' : named && mode === 'skip_intro' ? 'Skip intro' : 'Fresh session';
  return benchmarkVersion(source, series, { kind: 'interactive', start,
    track: manifest.track, scummbench: manifest.scummbench, backend: manifest.scummweb, edition: null });
}

// Only the loopback reader accepts these provisional snapshots. Never follow
// a descriptor from an artifact into a browser profile or native journal.
async function liveResult(directory, manifest) {
  const file = path.join(directory, 'live.json');
  const stat = await lstat(file).catch(() => null);
  const age = Date.now() - stat?.mtimeMs;
  if (!stat?.isFile() || stat.size > 65536 || age < -1000 || age > 20000) throw new Error('in_progress');
  const data = await json(file);
  const { run_id: id, game, started_at, actions, api_equivalent_usd: total, progress_revision: revision } = data;
  const validCost = value => value === null || (Number.isFinite(value) && value >= 0);
  if (typeof id !== 'string' || typeof game !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || !validCost(total) || !Array.isArray(data.points) || data.points.length > 100
    || (revision !== null && (typeof revision !== 'string' || !HASH.test(revision))) || (!revision && data.points.length)
    || typeof started_at !== 'string' || new Date(started_at).toISOString() !== started_at) throw new Error('invalid_live');
  let previous = 0;
  const tokenCount = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  const points = data.points.map(({ actions, progress, api_equivalent_usd, tokens }) => {
    if (!validCost(api_equivalent_usd) || (api_equivalent_usd !== null && (api_equivalent_usd < previous
      || (total !== null && api_equivalent_usd > total)))) throw new Error('invalid_live');
    previous = api_equivalent_usd ?? previous;
    return { actions, progress, api_equivalent_usd, tokens: tokenCount(tokens) };
  });
  const series = { progressRevision: revision ?? 'Pending' };
  const source = { id, game, category: manifest ? 'interactive' : 'full-game' };
  const parts = data.token_breakdown;
  const breakdown = Array.isArray(parts) && parts.length === 3 && parts.every(n => tokenCount(n) != null)
    && parts[1] <= parts[0] && parts[0] + parts[2] === tokenCount(data.tokens) ? parts : null;
  const run = { id, date: started_at.slice(0, 10), started_at, actions, tokens: tokenCount(data.tokens),
    token_breakdown: breakdown, outcome: 'in_progress',
    completion_verified: false, completion_actions: null, points, live: true,
    ...(!points.length && { evidence_status: 'actions_only' }) };
  let version;
  if (manifest) {
    if (data.kind !== 'interactive_mcp' || manifest.run_id !== id || manifest.game_id !== game
      || manifest.started_at !== started_at) throw new Error('invalid_live');
    version = interactiveVersion(source, series, manifest, manifest.launch_mode);
    run.label = label(manifest.agent?.label, 'Run ' + id.slice(0, 8));
    if (manifest.category === 'full-game') Object.assign(run, { category: 'full-game', api_equivalent_usd: total,
      agent_version: label(manifest.agent.version, null), agent_commit: COMMIT.test(manifest.agent.commit_id) ? manifest.agent.commit_id : null });
  } else {
    const { task, sha256 } = gameTask(game);
    if (data.kind !== 'full-game' || data.task_sha256 !== sha256) throw new Error('invalid_live');
    const backend = await json(path.join(directory, 'backend-provenance.json'));
    version = fixedVersion(source, series, { task_sha256: sha256, budgets: task.budgets, category: task.category,
      track: task.track, backend, scummbench: data.scummbench }, task);
    Object.assign(run, { label: label(data.label, 'Agent'), category: 'full-game', api_equivalent_usd: total });
  }
  return { source, version, run };
}

export async function interactiveResult(directory, { localCosts = false } = {}) {
  const manifest = await json(path.join(directory, 'run.json'));
  if (manifest.kind !== 'interactive_mcp') throw new Error('unsupported_run');
  if (localCosts && manifest.status === 'in_progress' && !manifest.finished_at) return liveResult(directory, manifest);
  if (manifest.status === 'in_progress' || !manifest.finished_at) throw new Error('in_progress');
  if (manifest.progress_capture?.state !== 'available' || !HASH.test(manifest.progress_capture?.sha256 ?? '')) throw new Error('missing_progress');
  const progress = await read(path.join(directory, 'progress.jsonl'));
  if (digest(progress) !== manifest.progress_capture.sha256) throw new Error('invalid_evidence');
  const events = await lines(path.join(directory, 'trajectory.jsonl'));
  const submissions = events.filter(e => e.type === 'mcp_request' && e.params?.name === 'act')
    .map(e => ({ timestamp: e.timestamp, count: Array.isArray(e.params.arguments?.actions) ? e.params.arguments.actions.length : 0 }));
  const named = manifest.category === 'full-game';
  const extras = {};
  const charges = [];
  if (named) {
    const meter = createMeter(manifest.prices);
    for (const event of events.filter(e => e.type === 'model_usage')) {
      const missing = manifest.usage_reporting && event.calls === null;
      if (event.batch !== charges.length + 1 || (!missing && !Array.isArray(event.calls))
        || meter.add(missing ? undefined : event.calls) !== event.cumulative_usd) throw new Error('invalid_usage');
      charges.push({ at: Date.parse(event.timestamp), usd: event.cumulative_usd, tokens: totalTokens(meter.summary()) });
    }
    const summary = interactiveSummary(meter, manifest, manifest.reason);
    if (stable(summary) !== stable(manifest.model_usage)) throw new Error('invalid_usage');
    if (localCosts) Object.assign(extras, { tokens: totalTokens(summary), token_breakdown: tokenBreakdown(summary),
      api_equivalent_usd: summary.api_equivalent_usd, category: 'full-game',
      agent_version: manifest.agent.version, agent_commit: manifest.agent.commit_id });
  }
  const series = pricedSeries({ game: manifest.game_id, session: manifest.mechanics_session_id,
    started: manifest.started_at, finished: manifest.finished_at, totalActions: manifest.usage?.submitted_actions,
    onMilestone: (point, _at, _index, tokens) => { point.tokens = tokens; },
    submissions, samples: progress.split('\n').filter(Boolean).map(JSON.parse) }, named && localCosts ? charges : null);
  const source = { id: manifest.run_id, game: manifest.game_id, category: 'interactive' };
  if (named && localCosts && manifest.agent.dirty === false) source.session = manifest.mechanics_session_id;
  if (named && localCosts && manifest.usage_reporting) source.automatic = true;
  const launch = events.find(e => e.type === 'mcp_request' && e.params?.name === 'session' && e.params.arguments?.operation === 'start');
  const mode = launch?.params.arguments.mode ?? 'skip_intro';
  if (named && (!launch || (launch.params.arguments.game ?? 'flight-of-the-amazon-queen') !== manifest.game_id
    || (manifest.launch_mode ? mode !== manifest.launch_mode : mode !== 'beginning' || launch.params.arguments.run_id !== manifest.run_id))) {
    throw new Error('invalid_launch');
  }
  const version = interactiveVersion(source, series, manifest, mode);
  const fallback = `Run ${source.id.slice(0, 8)}`;
  return { source, version, run: displayRun(source.id, named && localCosts ? label(manifest.agent.label, fallback) : fallback, manifest.finished_at,
    manifest.usage.submitted_actions, 'stopped', series, { recorded_outcome: manifest.status, ...extras }) };
}

export function createResultsFeed({ runsDirectory, registryDirectory = path.join(root, '.local/archive-registry'),
  localCosts = false, readFixed = fixedResult, verifyArchiveManifests = false, archiveDirectory = path.join(root, 'runs/archives') } = {}) {
  const stores = runsDirectory ? [path.resolve(runsDirectory)] : [...new Set([path.join(root, 'runs'),
    ...(process.env.SCUMMBENCH_RUNS_DIR ? [path.resolve(process.env.SCUMMBENCH_RUNS_DIR)] : [])])];
  let pending;
  const collect = async () => {
    const diagnostics = { discovered: 0, plotted: 0, counts_only: 0, unavailable: {} }, games = new Map(), seen = new Set();
    const sessions = new Map();
    const add = item => {
      if (seen.has(item.source.id)) return;
      if (!/^[a-z0-9][a-z0-9-]{0,120}$/.test(item.source.game)) throw new Error('invalid_evidence');
      validateResults({ schema_version: 1, games: [{ id: item.source.game, label: title(item.source.game), benchmarks: [{ ...item.version, runs: [item.run] }] }] });
      seen.add(item.source.id);
      if (!games.has(item.source.game)) games.set(item.source.game, { id: item.source.game, label: title(item.source.game), benchmarks: [] });
      const game = games.get(item.source.game);
      let version = game.benchmarks.find(v => v.id === item.version.id);
      if (!version) { version = { ...item.version, runs: [] }; game.benchmarks.push(version); }
      version.runs.push(item.run);
      if (item.source.session) {
        const key = item.source.session;
        sessions.set(key, sessions.has(key) ? null : item);
      }
      if (!item.run.points.length) diagnostics.counts_only++;
      else diagnostics.plotted++;
    };
    const unavailable = error => {
      const reasons = ['in_progress', 'missing_progress', 'mixed_or_missing_progress_revision', 'unverified_ending', 'action_count_mismatch'];
      const reason = reasons.includes(error.message) ? error.message : 'invalid_or_incomplete_evidence';
      diagnostics.unavailable[reason] = (diagnostics.unavailable[reason] ?? 0) + 1;
    };
    const candidates = new Map();
    for (const store of stores) for (const candidate of await discover(store, localCosts)) candidates.set(candidate.directory, candidate);
    for (const candidate of candidates.values()) {
      diagnostics.discovered++;
      try {
        if (candidate.kind === 'live') add(await liveResult(candidate.directory));
        else {
          const reader = candidate.kind === 'fixed' ? readFixed : interactiveResult;
          add(await reader(candidate.directory, { localCosts }));
        }
      }
      catch (error) { unavailable(error); }
    }
    let receipts = [];
    try {
      if ((await lstat(registryDirectory)).isSymbolicLink()) throw new Error('Linked registry');
      receipts = await readdir(registryDirectory, { withFileTypes: true });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const entry of receipts.filter(e => e.isFile() && /^[a-f0-9]{64}\.json$/.test(e.name))) {
      diagnostics.discovered++;
      try {
        const receipt = await json(path.join(registryDirectory, entry.name));
        if (receipt.results_owner !== 'scummbench' || receipt.trajectory_sha256 !== entry.name.slice(0, -5)) throw new Error('invalid_evidence');
        let archivePlayer;
        const matchCosts = localCosts && receipt.archive && receipt.status !== 'in_progress';
        if (verifyArchiveManifests || matchCosts) {
          const archive = path.resolve(receipt.archive ?? '');
          if (!archive.startsWith(path.resolve(archiveDirectory) + path.sep) || !HASH.test(receipt.archive_manifest_sha256 ?? '')) throw new Error('invalid_evidence');
          for (let item = archive; item !== path.dirname(item); item = path.dirname(item)) {
            if ((await lstat(item)).isSymbolicLink()) throw new Error('invalid_evidence');
          }
          const bytes = await read(path.join(archive, 'run.json'));
          if (digest(bytes) !== receipt.archive_manifest_sha256) throw new Error('invalid_evidence');
          if (matchCosts) {
            // Conversation IDs and benchmark IDs have independent lifetimes.
            // A conversation can include disposable checks before the game.
            const stats = JSON.parse(bytes);
            if (stats.trajectory?.sha256 !== receipt.trajectory_sha256) throw new Error('invalid_evidence');
            const agent = stats.agent;
            if (agent?.dirty === false && COMMIT.test(agent.commit_id) && Array.isArray(stats.sessions)) {
              const session = stats.verified_progress?.session_id ?? (stats.sessions.length === 1 ? stats.sessions[0] : null);
              const match = stats.sessions.includes(session) && sessions.get(session);
              const cost = stats.api_cost;
              const usd = cost?.status === 'priced' && cost.currency === 'USD' && typeof cost.total_api_price_usd === 'string'
                && cost.total_api_price_usd.trim() ? Number(cost.total_api_price_usd) : null;
              const price = { api_equivalent_usd: Number.isFinite(usd) && usd >= 0 ? usd : null, cost_source: 'registered archive' };
              if (match && stats.game_id === match.source.game && agent.name === match.run.label
                && agent.commit_id === match.run.agent_commit && agent.version === match.run.agent_version) {
                if (!match.source.automatic && match.run.api_equivalent_usd == null) Object.assign(match.run, price);
                continue;
              }
              // A verified archive may arrive while the player keeps the game open.
              if (stats.game_id === receipt.display_result?.source?.game) {
                archivePlayer = { ...price, label: label(agent.name, receipt.display_result.run.label), category: 'full-game' };
              }
            }
          }
        }
        if (!receipt.display_result) throw new Error(receipt.display_unavailable_reason ?? 'missing_progress');
        const raw = receipt.display_result;
        const item = { source: { id: raw.source?.id, game: raw.source?.game }, version: {
          id: raw.version?.id, label: raw.version?.label, context: raw.version?.context, contract: Object.fromEntries(
            ['game_edition', 'start', 'track', 'progress_revision', 'action_revision', 'completion_revision', 'toolset_revision', 'scummbench_revision', 'mechanics_revision', 'runtime_revision']
              .map(key => [key, raw.version?.contract?.[key]])), isolated: raw.version?.isolated === true,
        }, run: Object.fromEntries(['id', 'label', 'date', 'finished_at', 'actions', 'outcome', 'completion_verified', 'completion_actions', 'recorded_outcome', 'evidence_status', 'agent_version', 'agent_commit', 'progress_percent', 'missing_data', 'screenshot_status']
          .map(key => [key, raw.run?.[key]])) };
        if (archivePlayer) Object.assign(item.run, archivePlayer);
        item.run.points = raw.run?.points?.map(point => ({ actions: point.actions, progress: point.progress }));
        if (!HASH.test(item.version.id ?? '') || item.run.id !== item.source.id
          || !/^(?:archive-)?[a-f0-9-]{36,64}$/.test(item.source.id ?? '')) throw new Error('invalid_evidence');
        // Validate the display projection before it can affect other runs.
        validateResults({ schema_version: 1, games: [{ id: item.source.game, label: title(item.source.game), benchmarks: [{ ...item.version, runs: [item.run] }] }] });
        add(item);
      } catch (error) { unavailable(error); }
    }
    const data = { schema_version: 1, games: [...games.values()].sort((a, b) => a.label.localeCompare(b.label)), diagnostics };
    for (const game of data.games) game.benchmarks.sort((a, b) => b.runs.map(r => r.finished_at ?? r.date).sort().at(-1).localeCompare(a.runs.map(r => r.finished_at ?? r.date).sort().at(-1)) || a.id.localeCompare(b.id));
    validateResults(data);
    return { ...data, revision: digest(stable(data)) };
  };
  return () => pending ??= collect().finally(() => { pending = null; });
}
