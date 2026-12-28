import { validateResults, selectBenchmark, actionsToFinish, shortDate } from './results-model.js';
import { ProgressChart, gameAttempts, fullGameAttempts, followAttempt, compareRuns, publishedSeries, tableCost, tokenLabel, usd } from './chart.js';
import { local as isLocal, gameHeader, gameUrl, mountLibrary, recordings } from './library.js';
import { LiveResults } from './live-results.js';

const $ = id => document.getElementById(id);
const parameters = new URLSearchParams(location.search);
const snapshotUrl = './results.json';
const watching = isLocal && parameters.has('watch') && parameters.get('demo') !== '1';
const home = !watching && !parameters.get('game') && !parameters.has('benchmark') && parameters.get('demo') !== '1';
const library = home ? mountLibrary() : null;
$('details').hidden = home;
if (!home) gameHeader(parameters.get('game'), watching ? 'live' : 'runs', { focused: watching && !!parameters.get('watch') });
if (watching) {
  $('results').hidden = $('game-runs').hidden = true;
  document.querySelector('.selection').hidden = false;
  $('live-panel').hidden = false;
}
let replayRows, loadingRecordings = false;
async function refreshRecordings() {
  if (state.demo || loadingRecordings) return;
  loadingRecordings = true;
  try {
    const rows = await recordings();
    if (state.demo) return;
    if (JSON.stringify(rows) === JSON.stringify(replayRows)) {
      if (!home && !watching && rows.some(r => r.game === state.game && summaries.get(r.id)?.retryAt <= Date.now())) render();
      return;
    }
    replayRows = rows;
    // Keep a requested benchmark intact until the first results load resolves.
    if (home || watching || $('results').getAttribute('aria-busy') !== 'true') render();
  } catch { /* The recording service is independent of benchmark results. */ }
  finally { loadingRecordings = false; }
}
function replayFor(id) {
  return !state.demo && replayRows?.find(row => row.game === state.game && row.id === id);
}
function replayLink(cell, match) {
  cell.textContent = '–';
  if (!match) return;
  cell.replaceChildren(Object.assign(document.createElement('a'), {
    href: gameUrl(state.game, 'replays', match.id), textContent: match.finished === false ? '▶ Snapshot' : '▶ Replay',
  }));
}
function dialogReplay(id) {
  const watch = $('watch-replay'), match = replayFor(id);
  watch.hidden = !match;
  if (match) {
    watch.textContent = match.live ? 'Watch live ↗' : match.finished === false ? 'Watch snapshot ↗' : 'Watch replay ↗';
    watch.href = gameUrl(state.game, match.live ? 'live' : 'replays', id);
  }
}
const resultsUrl = isLocal ? './api/results' : location.origin === 'https://scummbench.tsilva.eu'
  ? 'https://scummbench-results.tsilva.eu/results/current.json' : snapshotUrl;
const unavailableResults = { schema_version: 1, games: [] };
const state = { data: unavailableResults, game: parameters.get('game'), benchmark: parameters.get('benchmark'), demo: parameters.get('demo') === '1' };
let spectator, compareHeadless;
export function attachComparison(update) {
  compareHeadless = update;
  if (!home && !watching && !state.demo && replayRows) render();
}
// The loopback entry point attaches after the first results load. Keep the
// public module graph independent of private dashboard assets.
export function attachSpectator(mount) {
  if (!watching || state.data.publication) return;
  const update = mount(parameters);
  spectator = (data, demo, stale) => update(data, demo, stale, replayRows);
  spectator(state.data, state.demo, feedStale);
}
let loadRevision = 0, preferredMetric = state.demo ? 'perToken' : 'actions';
let feedStale = false;
let followNew = !state.benchmark, preferredGame = state.game, followedId, inspectedId;
const outcome = run => run.live ? 'Playing' : run.outcome.replaceAll('_', ' ');
async function fetchResults(signal) {
  const bounded = AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]);
  const options = { cache: 'no-store', signal: bounded };
  let response = await fetch(resultsUrl, options);
  if (response.status === 404 && resultsUrl !== snapshotUrl) response = await fetch(snapshotUrl, options);
  if (!response.ok) throw new Error('Results could not be loaded.');
  return validateResults(await response.json());
}
function markFresh() {
  if (feedStale) $('announcement').textContent = 'Results connection restored.';
  feedStale = false;
  $('data-source').hidden = true;
}
function acceptUpdate(data) {
  if (state.demo) return;
  if (feedStale) spectator?.(data, false);
  markFresh();
  if (isLocal && !watching) refreshRecordings();
  if (state.data.revision === data.revision) return;
  state.data = data; render();
}
const live = new LiveResults({ fetchResults, onData: acceptUpdate,
  onError: () => {
    feedStale = true;
    spectator?.(state.data, state.demo, true);
    $('data-source').hidden = watching;
    $('data-source').textContent = 'Results · retrying';
    $('data-source').title = 'Showing the last successful results. Click to retry now.';
    $('announcement').textContent = 'Results could not refresh. Showing the last successful data; retrying automatically.';
  }, visible: () => !document.hidden });
const chart = new ProgressChart({ canvas: $('chart'), tooltip: $('tooltip'), onSelect(run) {
  if (run.unverified) location.assign(gameUrl(state.game, run.live ? 'live' : 'replays', run.id));
  else showRun(run);
} });
function syncUrl() {
  const url = new URL(location.href);
  for (const [key, value] of Object.entries({ demo: state.demo ? '1' : null, game: state.game, benchmark: state.benchmark })) {
    if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
  }
  history.replaceState(null, '', url);
}
// Load only the sanitized timeline indexes for this game, never video.
// Limit concurrent reads and ignore a response superseded by a live update.
const summaries = new Map(), pendingIndexes = new Set();
let selectedReplay;
function replayMetrics(rows) {
  const relevant = rows.filter(r => r.index).sort((a, b) => Number(b.live) - Number(a.live)
    || b.started.localeCompare(a.started));
  for (const item of relevant) {
    if (pendingIndexes.size >= 3) break;
    const cached = summaries.get(item.id);
    if (pendingIndexes.has(item.id) || (cached?.index === item.index && !(cached.retryAt <= Date.now()))) continue;
    pendingIndexes.add(item.id);
    publishedSeries(item).then(series => {
      summaries.set(item.id, { index: item.index, series });
    }).catch(() => {
      summaries.set(item.id, { index: item.index, retryAt: Date.now() + 30000 });
    }).finally(() => {
      pendingIndexes.delete(item.id);
      if (!state.demo && state.game === item.game) render();
    });
  }
  return rows.map(item => {
    const cached = summaries.get(item.id);
    return cached?.series && (cached.index === item.index || item.live) ? { ...item, series: { ...cached.series, live: item.live } } : item;
  });
}

function chartRuns(rows, runs) {
  const previews = rows.filter(r => !r.run && r.recording.series?.points.length).map(r => r.recording.series);
  // A standalone replay has no benchmark contract. It can be inspected
  // on its own but cannot be ranked against a verified attempt or another map.
  const selected = previews.find(r => r.id === selectedReplay);
  if (selected) return [selected];
  const playing = followNew && previews.find(r => r.live);
  if (playing && !runs.some(r => r.live)) return [playing];
  if (!runs.some(r => r.points.length) && previews.length) return [previews[0]];
  return runs;
}

function renderAttempts(attempts, charted) {
  const headless = attempts.some(({ recording }) => recording?.headless);
  $('run-count').textContent = attempts.length;
  for (const name of ['turns', 'time', 'health']) $(name + '-heading').hidden = !headless;
  const rows = $('attempt-rows');
  rows.replaceChildren();
  $('game-runs').hidden = !attempts.length;
  for (const { version, run, recording, timestamp } of attempts) {
    const row = rows.insertRow(), cell = row.insertCell();
    const live = run?.live || recording?.live;
    const series = charted.find(entry => entry.run === (run ?? recording?.series));
    const evidence = run ?? recording.series ?? recording;
    const label = run?.label || recording.agent || 'Run';
    const name = document.createElement(run || recording.series?.points.length ? 'button' : 'span');
    name.textContent = label;
    if (name.tagName === 'BUTTON') {
      name.className = 'text-button';
      name.onclick = () => {
        followNew = false;
        selectedReplay = run ? null : recording.id;
        followedId = run?.id;
        if (run) state.benchmark = version.id;
        render();
        if (run) showRun(run);
      };
      name.title = run ? version.label : 'Show this unverified replay on its own';
    }
    const color = series?.color ?? recording?.color;
    if (color) {
      name.classList.add('charted');
      name.style.setProperty('--dot', color);
    }
    if (series) {
      series.row = row;
      row.onpointerenter = name.onfocus = () => chart.highlight(series);
      row.onpointerleave = name.onblur = () => chart.highlight(null);
    }
    cell.append(name);
    const id = (run?.id ?? recording.id).replace(/^archive-/, '').slice(0, 8);
    if (!label.includes(id)) cell.append(Object.assign(document.createElement('small'), { textContent: ' #' + id }));
    const date = row.insertCell();
    date.textContent = timestamp.length === 10 ? timestamp : new Date(timestamp).toISOString().slice(0, 19).replace('T', ' ');
    const progress = evidence.points?.at(-1)?.progress ?? evidence.progress_percent;
    const score = row.insertCell();
    score.textContent = progress == null ? 'Unknown' : progress + '%';
    row.insertCell().textContent = evidence.actions?.toLocaleString('en-US') ?? 'Unknown';
    const usage = evidence.tokens == null && recording?.series ? recording.series : evidence;
    const total = row.insertCell(), detail = row.insertCell();
    total.textContent = tokenLabel(usage.tokens);
    if (total.textContent !== 'Unknown') total.title = usage.tokens.toLocaleString('en-US') + ' tokens';
    const parts = usage.token_breakdown;
    if (Array.isArray(parts) && parts.length === 3 && parts[0] + parts[2] === usage.tokens
        && parts[1] <= parts[0] && parts.every(n => Number.isSafeInteger(n) && n >= 0)) {
      detail.textContent = parts.map(tokenLabel).join(' / ');
      const [input, cached, output] = parts.map(n => n.toLocaleString('en-US'));
      detail.title = input + ' input (including ' + cached + ' cached), ' + output + ' output';
    } else detail.textContent = 'Unknown';
    row.insertCell().textContent = tableCost(evidence.api_equivalent_usd ?? recording?.series?.api_equivalent_usd);
    const status = live ? 'Live' : run ? outcome(run) : recording.failed ? 'Failed' :
      recording.finished === false ? 'Paused' : recording.headless ? 'Local' : 'Unverified';
    const outcomeCell = row.insertCell();
    outcomeCell.className = 'outcome';
    outcomeCell.textContent = status.charAt(0).toUpperCase() + status.slice(1);
    if (headless) {
      if (recording?.headless) recordingDetails(row, recording, score, progress);
      else for (let i = 0; i < 3; i++) row.insertCell().textContent = '–';
    }
    const replay = row.insertCell();
    if (live && state.demo) {
      row.classList.add('playing');
      replay.textContent = 'Sample';
    } else if (live) {
      row.classList.add('playing');
      replay.append(Object.assign(document.createElement('a'), {
        href: gameUrl(state.game, 'live', run?.id ?? recording.id), textContent: 'Watch live',
      }));
    } else if (recording && ['finalizing', 'recovering'].includes(recording.recording)) replay.textContent = 'Preparing';
    else if (recording?.playable === false) replay.textContent = 'Unavailable';
    else replayLink(replay, recording);
    row.classList.toggle('completed', !!run?.completion_verified);
  }
}

function recordingDetails(row, entry, score, progress) {
  const seconds = Math.floor(entry.duration / 1000);
  row.insertCell().textContent = entry.decisions?.toLocaleString() ?? 'Unknown';
  row.insertCell().textContent = entry.duration == null ? '–' :
    [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
  const note = {
    missing: 'Compute progress', outdated: 'Recompute progress', blocked: 'Cannot recompute',
    unknown: 'Map unavailable', recomputed: 'Recomputed', pending: progress == null ? '' : 'Earlier map',
  }[entry.progressState];
  if (note) score.append(document.createElement('br'), Object.assign(document.createElement('small'), {
    className: ['outdated', 'missing'].includes(entry.progressState) ? 'needs-progress' : 'muted',
    textContent: note,
  }));
  const health = row.insertCell();
  const status = {
    recording: 'Recording', suspended: 'Suspended', degraded: 'Trace incomplete', finalizing: 'Saving', recovering: 'Rebuilding from journal',
    ready: 'Saved', recovered: 'Recovered', failed: entry.recordingError === 'storage' ? 'Save failed'
      : entry.recordingError === 'recovery' ? 'Recovery failed' : 'Recording failed',
  };
  health.textContent = status[entry.recording] ?? (entry.playable ? 'Available' : 'Unknown');
  if (entry.blocks) {
    health.append(document.createElement('br'), Object.assign(document.createElement('small'), {
      className: 'muted', textContent: entry.blocks + (entry.blocks === 1 ? ' block saved' : ' blocks saved'),
      title: entry.checkpointTick ? 'Last checkpoint at tick ' + entry.checkpointTick : '',
    }));
  }
}

function renderHeadless(entries) {
  $('headless-runs').hidden = !entries.length;
  if (!entries.length) return entries;
  const compared = compareHeadless?.(entries) ?? entries;
  const count = entries.filter(row => ['outdated', 'missing'].includes(row.progressState)).length;
  const notice = $('headless-runs').querySelector('p');
  notice.textContent = 'Local, unscored attempts';
  if (count) {
    notice.append(' · ' + count + (count === 1 ? ' run needs' : ' runs need') + ' progress recomputed. ',
      Object.assign(document.createElement('code'), { textContent: 'scummbench regrade --game ' + entries[0].game + ' --apply' }));
  }
  return compared;
}

function render() {
  // Recordings can load before results. Only a successful feed can confirm zero runs.
  if (home) { library(state.data === unavailableResults ? null : state.data, replayRows); return; }
  const available = state.data.games;
  const scoped = state.game ? available.filter(game => game.id === state.game) : available;
  if (watching) {
    spectator?.(state.data, state.demo, feedStale);
    return;
  }
  const attempts = isLocal && !state.demo ? fullGameAttempts(scoped) : [];
  const target = followAttempt(attempts, followedId, followNew && !$('run-dialog').open, preferredGame)
    ?? (!state.benchmark && attempts.find(item => !state.game || item.game.id === state.game));
  if (target) { state.game = target.game.id; state.benchmark = target.version.id; }
  const { game, benchmark, runs } = selectBenchmark({ games: scoped }, state.game, state.benchmark);
  state.game = game?.id ?? state.game; state.benchmark = benchmark?.id;
  followedId = runs.find(run => run.live)?.id;
  gameHeader(state.game, 'runs', { label: game?.label });
  $('data-source').hidden = !state.demo && !feedStale;
  $('data-source').classList.toggle('sample-label', state.demo);
  if (state.demo) {
    $('data-source').textContent = 'Sample data';
    $('data-source').title = 'Switch to recorded results';
  }
  const recordingsForGame = state.demo ? [] : replayMetrics(replayRows?.filter(row => row.game === state.game) ?? []);
  const headless = renderHeadless(recordingsForGame.filter(row => row.headless)
    .sort((a, b) => b.started.localeCompare(a.started)));
  const rows = gameAttempts(game ?? { id: state.game, benchmarks: [] },
    [...headless, ...recordingsForGame.filter(row => !row.headless)]);
  const candidates = chartRuns(rows, runs);
  const selector = $('metric');
  const choices = new Map([...selector.options].map(option => {
    const list = compareRuns(candidates, option.value);
    option.disabled = !list.length;
    return [option.value, list];
  }));
  selector.value = choices.get(preferredMetric)?.length ? preferredMetric : 'actions';
  const charted = choices.get(selector.value);
  document.querySelector('.chart-heading').hidden = !rows.length || (!charted.length && !!headless.length);
  $('chart-wrap').hidden = !charted.length;
  $('chart-note').hidden = !!charted.length || !rows.length || !!headless.length;
  $('chart-note').textContent = pendingIndexes.size ? 'Loading measurements…' : 'No aligned progress measurements for these runs.';
  selector.hidden = !charted.length;
  $('empty').hidden = !!rows.length;
  $('sample-button').hidden = state.demo;
  $('sample-button').textContent = 'Explore sample runs';
  $('sample-button').onclick = () => load(true);
  $('announcement').textContent = (state.demo ? 'Sample data. ' : '') + $('game-title').textContent + ', ' + rows.length + ' runs.';
  $('results').setAttribute('aria-busy', 'false');
  $('chart').setAttribute('aria-label', selector.selectedOptions[0].textContent + '. Use arrow keys to inspect milestones.');
  chart.update(charted, selector.value);
  renderAttempts(rows, charted);
  if ($('run-dialog').open) {
    const current = runs.find(run => run.id === inspectedId);
    if (current) showRun(current);
    else $('run-dialog').close();
  }
  spectator?.(state.data, state.demo);
  syncUrl();
}
async function load(demo) {
  live.stop(); feedStale = false;
  if (!demo && !state.demo) refreshRecordings();
  const revision = ++loadRevision;
  $('results').setAttribute('aria-busy', 'true');
  try {
    let data;
    if (demo) data = (await import('./sample-data.js')).demoResults();
    else {
      data = await fetchResults();
    }
    if (revision !== loadRevision) return;
    const previousDemo = state.demo;
    state.data = validateResults(data); state.demo = demo;
    if (demo !== previousDemo) {
      preferredMetric = demo ? 'perToken' : 'actions';
      state.benchmark = followedId = selectedReplay = null;
      followNew = true;
    }
    if (!demo && previousDemo) refreshRecordings();
    if (demo && !state.data.games.some(game => game.id === state.game)) {
      preferredGame = state.game = state.data.games[0]?.id;
      state.benchmark = null;
    }

    render();
    if (!demo) live.start();
  } catch {
    if (revision !== loadRevision) return;
    // Clear the previous chart rather than showing stale or mislabelled results.
    state.data = unavailableResults; state.demo = demo;
    render();
    $('empty').hidden = !$('game-runs').hidden;
    $('empty-title').textContent = 'Results are unavailable';
    $('empty-description').textContent = 'The results could not be read. Please try again.';
    $('sample-button').hidden = false; $('sample-button').textContent = 'Try again';
    $('sample-button').onclick = () => load(demo);
    $('announcement').textContent = 'Results could not be loaded.';
    if (!demo) live.start();
  }
}
function showRun(run) {
  inspectedId = run.id;
  const { game, benchmark } = selectBenchmark(state.data, state.game, state.benchmark);
  $('run-title').textContent = run.label;
  dialogReplay(run.id);
  $('run-subtitle').textContent = `${game.label} · ${shortDate(run.date)} ${run.date.slice(0, 4)}${state.demo ? ' · Sample run' : ''}`;
  $('run-facts').replaceChildren();
  const facts = [
    ...(run.finished_at ? [['Recorded through (UTC)', run.finished_at.replace('T', ' ').replace('Z', '')]] : []),
    ['Benchmark version', benchmark.label], ['Outcome', run.completion_verified ? 'Verified completion' : run.task_succeeded ? 'Task succeeded; game unfinished' : outcome(run)],
    ['Game progress', run.points.length ? `${run.points.at(-1).progress}%` : run.progress_percent != null ? `${run.progress_percent}% (snapshot)` : 'Unavailable'], ['Submitted actions', run.actions?.toLocaleString() ?? 'Unavailable'],
    ...(Object.hasOwn(run, 'api_equivalent_usd') ? [['Total API cost (' + (run.cost_source ?? 'agent-reported usage') + ')', usd(run.api_equivalent_usd)]] : []),
    ['Actions to finish', actionsToFinish(run)?.toLocaleString() ?? (!run.points.length ? 'Unavailable' : 'Not completed')],
    ...(run.screenshot_status ? [['Screenshots', run.screenshot_status]] : []),
    ...(run.missing_data?.length ? [['Missing evidence', run.missing_data.join('; ')]] : []),
    ['Agent version', run.agent_version ?? 'Unknown'], ['Agent commit', run.agent_commit ?? 'Unknown'],
    ['Starting conditions', benchmark.contract.start], ['Track', benchmark.contract.track],
    ['Game edition', benchmark.contract.game_edition], ['Progress revision', benchmark.contract.progress_revision],
    ['Action definition', benchmark.contract.action_revision], ['Completion rule', benchmark.contract.completion_revision],
    ['Toolset revision', benchmark.contract.toolset_revision],
    ...(run.recorded_outcome ? [['Recorded outcome', run.recorded_outcome.replaceAll('_', ' ')]] : []),
    ...['scummbench_revision', 'mechanics_revision', 'runtime_revision'].filter(key => benchmark.contract[key])
      .map(key => [key.replaceAll('_', ' '), benchmark.contract[key]]),
  ];
  for (const [name, value] of facts) $('run-facts').append(Object.assign(document.createElement('dt'), { textContent: name }), Object.assign(document.createElement('dd'), { textContent: value }));
  $('run-cost').hidden = !Object.hasOwn(run, 'api_equivalent_usd');
  $('run-points').replaceChildren();
  for (const point of run.points) {
    const row = document.createElement('tr');
    for (const value of [point.milestone ?? 'Verified milestone', point.actions?.toLocaleString() ?? 'Unavailable', `${point.progress}%`]) row.append(Object.assign(document.createElement('td'), { textContent: value }));
    if (!$('run-cost').hidden) row.append(Object.assign(document.createElement('td'), { textContent: usd(point.api_equivalent_usd) }));
    $('run-points').append(row);
  }
  if (!$('run-dialog').open) $('run-dialog').showModal();
}
$('metric').addEventListener('change', event => { preferredMetric = event.target.value; render(); });
$('data-source').addEventListener('click', () => load(feedStale ? false : !state.demo));
$('about-button').addEventListener('click', () => {
  const diagnostics = state.data.diagnostics;
  const counts = Object.entries(diagnostics?.unavailable ?? {}).map(([name, count]) => `${count} ${name.replaceAll('_', ' ')}`);
  const freshness = state.data.publication?.mode === 'snapshot'
    ? `Published snapshot from ${new Date(state.data.publication.generated_at).toLocaleString()}. Checks for newly published results every 5 seconds.`
    : state.data.publication?.mode === 'automatic' ? `Verified results publish automatically. Last publication: ${new Date(state.data.publication.generated_at).toLocaleString()}. The page refreshes every 5 seconds; storage caches can take up to a minute to update.` : 'Live results refresh every 5 seconds.';
  $('feed-diagnostics').textContent = state.demo ? 'Sample data is illustrative and does not refresh.'
    : `${diagnostics?.plotted ?? 0} charted ${diagnostics?.plotted === 1 ? 'run' : 'runs'}. ${diagnostics?.counts_only ?? 0} legacy runs without an aligned trajectory.${counts.length ? ` Not charted: ${counts.join('; ')}.` : ''} ${freshness} Legacy versions isolate runs whose comparison provenance is incomplete.`;
  $('recorded-button').hidden = !state.demo;
  $('about-dialog').showModal();
});
$('recorded-button').addEventListener('click', () => { $('about-dialog').close(); if (state.demo) load(false); });
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('click', event => { if (event.target === dialog) { const box = dialog.getBoundingClientRect(); if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close(); } });
await load(state.demo);
if (watching || !isLocal) {
  // Headless attempts are independent of benchmark revisions.
  setInterval(() => { if (!document.hidden) refreshRecordings(); }, isLocal ? 1500 : 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshRecordings(); });
}
document.fonts.ready.then(() => chart.draw());
document.addEventListener('visibilitychange', () => { if (!document.hidden) live.refresh(); });
window.addEventListener('pagehide', () => live.stop());
window.addEventListener('pageshow', event => { if (event.persisted && !state.demo) live.start({ immediate: true }); });
