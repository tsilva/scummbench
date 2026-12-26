import { validateResults, selectBenchmark, actionsToFinish, shortDate } from './results-model.js';
import { ProgressChart, fullGameAttempts, followAttempt, hasCost, usd } from './chart.js';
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
  $('results').hidden = $('game-runs').hidden = $('context').hidden = true;
  document.querySelector('.version-control').hidden = true;
  $('live-panel').hidden = false;
}
let replayRows, loadingRecordings = false;
async function refreshRecordings() {
  if (state.demo || loadingRecordings) return;
  loadingRecordings = true;
  try {
    const rows = await recordings();
    if (state.demo) return;
    if (JSON.stringify(rows) === JSON.stringify(replayRows)) return;
    replayRows = rows;
    if (home || isLocal) render();
    else {
      const count = rows.filter(row => row.playable !== false && (!state.game || row.game === state.game)).length;
      $('replays-link').textContent = 'Replays (' + count + ')';
      $('live-link').textContent = 'Live (' + rows.filter(row => row.live && (!state.game || row.game === state.game)).length + ')';
      for (const cell of document.querySelectorAll('[data-recording]')) replayLink(cell, cell.dataset.recording);
      if (inspectedId) dialogReplay(inspectedId);
    }
  } catch { /* The recording service is independent of benchmark results. */ }
  finally { loadingRecordings = false; }
}
function replayFor(id) {
  return !state.demo && replayRows?.find(row => row.game === state.game && row.id === id);
}
function replayLink(cell, id) {
  const match = replayFor(id);
  cell.dataset.recording = id;
  cell.textContent = '–';
  if (!match) return;
  cell.replaceChildren(Object.assign(document.createElement('a'), {
    href: gameUrl(state.game, 'replays', id), textContent: match.live ? 'Watch live' : match.finished === false ? '▶ Snapshot' : '▶ Replay',
  }));
}
function dialogReplay(id) {
  const watch = $('watch-replay'), match = replayFor(id);
  watch.hidden = !match;
  if (match) {
    watch.textContent = match.finished === false ? 'Watch snapshot ↗' : 'Watch replay ↗';
    watch.href = gameUrl(state.game, 'replays', id);
  }
}
const resultsUrl = isLocal ? './api/results' : location.origin === 'https://scummbench.tsilva.eu'
  ? 'https://scummbench-results.tsilva.eu/results/current.json' : snapshotUrl;
const unavailableResults = { schema_version: 1, games: [] };
const state = { data: unavailableResults, game: parameters.get('game'), benchmark: parameters.get('benchmark'), demo: parameters.get('demo') === '1' };
let spectator, compareRuns;
export function attachComparison(update) {
  compareRuns = update;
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
let loadRevision = 0, preferCost = true;
let pendingData, feedStale = false;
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
const sourceLabel = data => data.publication?.mode === 'snapshot' ? 'Published results' : 'Live results';
const sourceHelp = data => data.publication?.mode === 'snapshot' ? 'Checks for newly published results every 5 seconds. Switch to sample data.' : data.publication?.mode === 'automatic' ? 'Verified results publish automatically. Switch to sample data.' : 'Refreshes every 5 seconds. Switch to sample data.';
function markFresh(data) {
  if (feedStale) $('announcement').textContent = 'Results connection restored.';
  feedStale = false;
  $('data-source').textContent = sourceLabel(data);
  $('data-source').title = sourceHelp(data);
}
function acceptUpdate(data) {
  if (state.demo) return;
  if (feedStale) spectator?.(data, false);
  markFresh(data);
  pendingData = null;
  if (isLocal && !watching) refreshRecordings();
  if (state.data.revision === data.revision) return;
  // A closed picker can retain keyboard focus indefinitely after selection.
  if (document.activeElement?.matches('select') && (!CSS.supports('selector(:open)') || document.activeElement.matches(':open'))) { pendingData = data; return; }
  const open = $('accessible-data').open;
  state.data = data; render();
  $('accessible-data').open = open;
}
const live = new LiveResults({ fetchResults, onData: acceptUpdate,
  onError: () => {
    feedStale = true;
    spectator?.(state.data, state.demo, true); $('data-source').textContent = 'Results · retrying';
    $('data-source').title = 'Showing the last successful results. Click to retry now.';
    $('announcement').textContent = 'Results could not refresh. Showing the last successful data; retrying automatically.';
  }, visible: () => !document.hidden });
const chart = new ProgressChart({ canvas: $('chart'), labels: $('run-labels'), tooltip: $('tooltip'), onSelect: showRun });
const option = (value, label) => Object.assign(document.createElement('option'), { value, textContent: label });
function setOptions(select, values, selected, empty) {
  select.replaceChildren(...(values.length ? values.map(value => option(value.id, value.label)) : [option('', empty)]));
  select.disabled = !values.length;
  if (selected) select.value = selected;
}
function syncUrl() {
  const url = new URL(location.href);
  for (const [key, value] of Object.entries({ demo: state.demo ? '1' : null, game: state.game, benchmark: state.benchmark })) {
    if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
  }
  history.replaceState(null, '', url);
}
function renderAttempts(attempts, charted) {
  const prices = isLocal && attempts.some(({ run }) => Object.hasOwn(run, 'api_equivalent_usd'));
  const versions = new Set(attempts.map(({ version }) => version.id)).size > 1;
  $('price-heading').hidden = !prices;
  $('version-heading').hidden = !versions;
  const rows = $('attempt-rows');
  rows.replaceChildren();
  $('game-runs').hidden = !attempts.length;
  for (const { version, run } of attempts) {
    const row = document.createElement('tr');
    const cell = document.createElement('td'), button = document.createElement('button');
    button.className = 'text-button';
    button.textContent = run.label;
    button.onclick = () => {
      followNew = false;
      followedId = run.id;
      if (state.benchmark !== version.id) { state.benchmark = version.id; render(); }
      showRun(run);
    };
    const index = charted.indexOf(run);
    if (index >= 0) {
      button.classList.add('charted');
      button.style.setProperty('--dot', $('run-labels').children[index].style.color);
    }
    cell.append(button); row.append(cell);
    const progress = run.points.at(-1)?.progress ?? run.progress_percent;
    for (const value of [run.date, progress == null ? 'Unknown' : progress + '%',
      run.actions?.toLocaleString() ?? 'Unknown', outcome(run), ...(prices ? [usd(run.api_equivalent_usd)] : []),
      ...(versions ? [version.label] : [])]) {
      row.append(Object.assign(document.createElement('td'), { textContent: value }));
    }
    const replay = row.insertCell();
    if (run.live && isLocal) {
      replay.append(Object.assign(document.createElement('a'), { href: gameUrl(state.game, 'live', run.id), textContent: 'Watch live' }));
    } else replayLink(replay, run.id);
    row.classList.toggle('completed', run.completion_verified);
    if (run.live) row.classList.add('playing');
    rows.append(row);
  }
}

function renderHeadless(entries) {
  $('headless-runs').hidden = !entries.length;
  const rows = $('headless-rows');
  rows.replaceChildren();
  entries.sort((a, b) => Number(!!b.live) - Number(!!a.live) || b.started.localeCompare(a.started));
  const compared = compareRuns?.(entries) ?? entries;
  const count = entries.filter(row => ['outdated', 'missing'].includes(row.progressState)).length;
  const notice = $('headless-runs').querySelector('p');
  notice.textContent = 'Local, unscored attempts';
  if (count) {
    notice.append(' · ' + count + (count === 1 ? ' run needs' : ' runs need') + ' progress recomputed. ',
      Object.assign(document.createElement('code'), { textContent: 'scummbench regrade --game ' + entries[0].game + ' --apply' }));
  }
  for (const entry of compared) {
    const row = rows.insertRow();
    const seconds = Math.floor(entry.duration / 1000);
    const duration = entry.live ? 'Live' : entry.duration == null ? 'Unknown' :
      [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
    for (const value of [entry.agent + ' · #' + entry.id.slice(0, 8), new Date(entry.started).toLocaleString(),
      entry.decisions?.toLocaleString() ?? 'Unknown', entry.actions?.toLocaleString() ?? 'Unknown', duration]) row.insertCell().textContent = value;
    if (entry.color) {
      row.cells[0].className = 'charted';
      row.cells[0].style.setProperty('--dot', entry.color);
    }
    const progress = entry.points?.at(-1)?.progress;
    const score = row.insertCell();
    score.textContent = progress == null ? 'Unknown' : progress + '%';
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
    const cell = row.insertCell();
    if (['finalizing', 'recovering'].includes(entry.recording)) {
      cell.textContent = 'Preparing';
      continue;
    }
    if (entry.live) {
      row.classList.add('playing');
      cell.append(Object.assign(document.createElement('a'), {
        href: gameUrl(entry.game, 'live', entry.id), textContent: 'Watch live',
      }));
      continue;
    }
    if (entry.failed && entry.recording !== 'failed') cell.append('Failed ');
    if (entry.playable) {
      const play = document.createElement('a');
      play.href = gameUrl(entry.game, 'replays', entry.id);
      play.textContent = '▶ Play';
      play.setAttribute('aria-label', 'Play replay for run ' + entry.id.slice(0, 8));
      cell.append(play);
    } else if (!entry.failed || entry.recording === 'failed') cell.textContent = 'Unavailable';
  }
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
  const active = scoped.flatMap(game => game.benchmarks.flatMap(version => version.runs.filter(run => run.live)));
  const recordingsForGame = state.demo ? undefined : replayRows?.filter(row => !state.game || row.game === state.game);
  const count = recordingsForGame?.filter(row => row.playable !== false).length;
  const headless = isLocal ? recordingsForGame?.filter(row => row.headless) ?? [] : [];
  const liveCount = isLocal ? active.length + headless.filter(row => row.live).length
    : recordingsForGame?.filter(row => row.live).length;
  renderHeadless(headless);
  const attempts = isLocal && !state.demo ? fullGameAttempts(scoped) : [];
  const target = followAttempt(attempts, followedId, followNew && !$('run-dialog').open, preferredGame)
    ?? (!state.benchmark && attempts.find(item => !state.game || item.game.id === state.game));
  if (target) { state.game = target.game.id; state.benchmark = target.version.id; }
  const { game, benchmark, runs } = selectBenchmark({ games: scoped }, state.game, state.benchmark);
  state.game = game?.id ?? state.game; state.benchmark = benchmark?.id;
  followedId = runs.find(run => run.live)?.id;
  const playing = !!followedId;
  gameHeader(state.game, 'runs', { label: game?.label, count, live: liveCount, demo: state.demo });
  setOptions($('benchmark'), game?.benchmarks ?? [], benchmark?.id, 'No benchmark versions');
  $('context').textContent = benchmark?.context ?? '';
  $('benchmark').hidden = !game?.benchmarks.length;
  $('data-source').textContent = state.demo ? 'Sample data' : feedStale ? 'Results · retrying' : sourceLabel(state.data);
  $('data-source').title = state.demo ? 'Switch to recorded results' : sourceHelp(state.data);
  const charted = runs.filter(run => run.points.length);
  document.querySelector('.chart-heading').hidden = !charted.length;
  $('chart-wrap').hidden = !charted.length; $('empty').hidden = !!charted.length || (!benchmark && !!headless.length);
  $('accessible-data').hidden = !runs.length;
  $('accessible-data').open = !!runs.length && !charted.length;
  $('empty-title').textContent = playing ? 'Waiting for native progress' : runs.length ? 'Recovered measurements' : benchmark ? 'No runs for this version yet' : 'No results yet';
  $('empty-description').textContent = playing ? 'The game is running. The chart will appear when ScummWEB reports progress.' : runs.length ? 'Available action totals and native progress are shown below. Missing measurements stay unavailable; no trajectory is drawn without verified action alignment.' : benchmark ? 'Choose another game or benchmark version to explore its results. Different versions stay separate.' : 'Recorded runs will appear here when they include a benchmark version and verified progress.';
  $('sample-button').hidden = state.demo || !!runs.length;
  $('sample-button').textContent = 'Explore sample runs';
  $('sample-button').onclick = () => load(true);
  $('announcement').textContent = `${state.demo ? 'Sample data. ' : ''}${game?.label ?? $('game-title').textContent}, ${benchmark?.label ?? 'no versions'}, ${runs.length} ${runs.length === 1 ? 'run' : 'runs'}.`;
  $('results').setAttribute('aria-busy', 'false');
  const showPrices = isLocal && runs.some(run => Object.hasOwn(run, 'api_equivalent_usd'));
  $('cost-column').hidden = !showPrices;
  $('data-rows').replaceChildren();
  for (const run of runs) for (const point of run.points.length ? run.points : [{ actions: run.actions, progress: run.progress_percent ?? null, snapshot: true }]) {
    const row = document.createElement('tr');
    const name = document.createElement('td'), button = document.createElement('button');
    button.className = 'text-button'; button.textContent = run.label; button.onclick = () => showRun(run); name.append(button); row.append(name);
    for (const value of [run.date, point.actions?.toLocaleString() ?? 'Unavailable', point.progress === null ? 'Unavailable' : `${point.progress}%${point.snapshot ? ' (snapshot)' : ''}`]) row.append(Object.assign(document.createElement('td'), { textContent: value }));
    if (showPrices) row.append(Object.assign(document.createElement('td'), { textContent: usd(point.api_equivalent_usd) }));
    $('data-rows').append(row);
  }
  const priced = isLocal && charted.length > 0 && charted.every(hasCost);
  const cost = priced && preferCost;
  $('metric').hidden = !priced;
  $('metric').textContent = cost ? 'Show actions' : 'Show API cost';
  $('chart-title').textContent = cost ? 'Progress vs API cost' : 'Progress vs actions';
  $('chart').setAttribute('aria-label', 'Game progress against ' + (cost ? 'cumulative API cost in USD' : 'submitted actions') + '. Select a run for details.');
  chart.update(charted, cost);
  // A row outside the chart switches to its own benchmark before opening.
  const rows = (state.demo ? [benchmark] : game?.benchmarks ?? []).flatMap(version =>
    (version?.runs ?? []).map(run => ({ run, version })));
  rows.sort((a, b) => Number(!!b.run.live) - Number(!!a.run.live)
    || (b.run.finished_at ?? b.run.started_at ?? b.run.date).localeCompare(a.run.finished_at ?? a.run.started_at ?? a.run.date));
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
  live.stop(); pendingData = null; feedStale = false;
  if (!demo && !state.demo) refreshRecordings();
  const revision = ++loadRevision;
  $('results').setAttribute('aria-busy', 'true');
  try {
    let data;
    if (demo) data = (await import('./sample-data.js')).sampleResults;
    else {
      data = await fetchResults();
    }
    if (revision !== loadRevision) return;
    const previousDemo = state.demo;
    state.data = validateResults(data); state.demo = demo;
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
$('metric').addEventListener('click', () => { preferCost = !preferCost; render(); });
$('benchmark').addEventListener('change', () => { followNew = false; followedId = undefined; state.benchmark = $('benchmark').value; render(); });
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
document.addEventListener('focusout', () => queueMicrotask(() => {
  if (pendingData && !state.demo && !document.activeElement?.matches('select')) {
    const data = pendingData; pendingData = null; acceptUpdate(data);
  }
}));
window.addEventListener('pagehide', () => live.stop());
window.addEventListener('pageshow', event => { if (event.persisted && !state.demo) live.start({ immediate: true }); });
