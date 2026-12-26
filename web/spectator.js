import { actionOverlay } from './action-overlay.js';
import { attachComparison, attachSpectator } from './app.js';
import { comparison } from './comparison.js';
import { gameHeader, gameTitle, gameUrl } from './library.js';
import { LiveResults } from './live-results.js';
import { LiveActionPacer, LiveTimeline, waitingForAgent } from './live-timeline.js';
import { usd } from './chart.js';
import { watchView, element, actionLog, timedActions, clock, stepTime, description, setPlaybackIcon } from './watch.js';

function liveControls(screen, timeline, render) {
  const player = element('div', 'watch-player');
  const controls = element('div', 'live-controls');
  const play = element('button', 'play');
  setPlaybackIcon(play, 'Pause');
  const slider = element('input', '');
  Object.assign(slider, { type: 'range', step: 'any', min: 0, max: 0, disabled: true });
  slider.setAttribute('aria-label', 'Live playback position');
  play.disabled = true;
  controls.append(play, slider);
  screen.replaceWith(player);
  player.append(screen, controls);

  let timer, last;
  function tick() {
    const now = performance.now();
    timeline.advance(now - last);
    last = now;
    render();
  }
  play.onclick = () => { timeline.toggle(); render(); };
  slider.oninput = () => { timeline.seek(slider.valueAsNumber); render(); };
  function update() {
    play.disabled = false;
    setPlaybackIcon(play, timeline.mode === 'paused' ? 'Play' : 'Pause');
    slider.disabled = timeline.start === timeline.end;
    slider.min = timeline.start;
    slider.max = timeline.end;
    slider.value = timeline.at;
    slider.setAttribute('aria-valuetext', clock(timeline.at) + ' of ' + clock(timeline.end));
    if (timeline.mode === 'playing' && !timer) {
      last = performance.now();
      timer = setInterval(tick, 100);
    } else if (timeline.mode !== 'playing' && timer) {
      clearInterval(timer);
      timer = null;
    }
  }
  return { player, update, stop: () => clearInterval(timer) };
}

function watch(item, detail, select) {
  const { game, run } = item;
  const { root, stats, screen, video, status, marker, time, values, fill, log, milestones, signal, summary } =
    watchView(game, run, { detail });
  const start = Date.parse(run.started_at);
  const elapsed = () => Math.max(0, Date.now() - start);
  const timeline = detail ? new LiveTimeline() : null;
  const pacer = detail ? new LiveActionPacer() : null;
  const waiting = element('span', 'watch-waiting', 'Waiting for agent');
  waiting.hidden = true;
  waiting.setAttribute('role', 'status');
  video.after(waiting);
  const controls = detail ? liveControls(screen, timeline, render) : null;
  const updateLog = detail ? actionLog(log, at => {
    if (timeline.mode !== 'paused') timeline.toggle();
    timeline.seekAction(at);
    render();
  }) : null;
  const overlay = detail ? actionOverlay(marker) : null;
  if (detail) document.getElementById('banner').append(stats);
  else root.onclick = () => select(run.id);
  let rows = [], visible = detail, data = run;
  let shownData, shownRows, highlighted;
  time.textContent = clock(elapsed());
  // A focused stream follows the tab. Only grid thumbnails need viewport
  // gating. A single callback may contain both exit and re-entry events.
  const observer = detail ? null : new IntersectionObserver(entries => {
    visible = entries.at(-1).isIntersecting;
    if (visible) refresh();
  });
  observer?.observe(root);
  function poll(resource, interval, consume, onError) {
    const poller = new LiveResults({ interval, visible: () => !document.hidden && visible,
      async fetchResults(signal) {
        const response = await fetch('./api/live/' + run.id + '/' + resource,
          { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]), cache: 'no-store' });
        if (!response.ok) throw new Error('Unavailable');
        return resource === 'frame' ? new Uint8Array(await response.arrayBuffer()) : response.json();
      }, onData: consume, onError });
    poller.start({ immediate: true });
    return poller;
  }

  let stopped = false, drawing = false, shownImage, wantedImage, connected, lastBatch;
  function placeMarker() {
    if (!shownImage || !detail) return;
    overlay(highlighted, updateLog.selection, video.width, video.height, timeline.mode !== 'paused');
  }
  function following() { return !timeline || timeline.mode === 'live'; }
  function updateWaiting() {
    const show = waitingForAgent({ live: following(), connected: !!connected,
      ready: !!shownImage && lastBatch != null && !signal.textContent,
      rows, actions: data.actions, selection: updateLog?.selection });
    if (waiting.hidden === show) waiting.hidden = !show;
  }
  function health() {
    const label = following() ? connected == null ? 'Connecting' : connected ? 'Live' : 'Reconnecting'
      : timeline.mode === 'paused' ? 'Paused' : 'Playing';
    if (status.textContent !== label) status.textContent = label;
    status.classList.toggle('connected', following() && !!connected);
    if (!connected) waiting.hidden = true;
  }

  // Coalesce rapid scrubs and discard a decode that finished after a seek.
  async function draw(image) {
    wantedImage = image;
    if (drawing || shownImage === image) return;
    drawing = true;
    try {
      const frame = await createImageBitmap(new Blob([image]));
      try {
        if (stopped || image !== wantedImage) return;
        if (video.width !== frame.width || video.height !== frame.height) {
          video.width = frame.width;
          video.height = frame.height;
          (controls?.player ?? screen).style.setProperty('--frame-ratio', frame.width / frame.height);
        }
        video.getContext('2d').drawImage(frame, 0, 0);
        shownImage = image;
        placeMarker();
        updateWaiting();
      } finally { frame.close(); }
    } catch {
      if (!stopped && image === wantedImage) { connected = false; health(); }
    } finally {
      drawing = false;
      if (!stopped && image !== wantedImage) draw(wantedImage);
    }
  }
  function showActivity(metrics, batch) {
    const previous = highlighted;
    if (detail) {
      highlighted = updateLog(batch, timeline.at, timeline.mode === 'paused',
        timeline.current ? timeline.start : Infinity, timeline.end, following() ? pacer.limit(timeline.at) : Infinity);
      placeMarker();
    }
    updateWaiting();
    if (shownData === metrics && shownRows === batch && previous === highlighted) return;
    const latest = batch.at(-1);
    // Both the metrics heartbeat and the action poll may trail a frame.
    // A selected turn already establishes how many steps were submitted.
    values[1].textContent = Math.max(metrics.actions, latest?.n ?? 0, highlighted?.lastInTurn ?? 0).toLocaleString();
    if (metrics.headless) {
      const turn = Math.max(latest?.turn ?? 0, highlighted?.turn ?? 0);
      values[2].textContent = turn ? Math.max(metrics.decisions ?? 0, turn) : metrics.decisions ?? 'Unknown';
    }
    if (shownData !== metrics) {
      shownData = metrics;
      const progress = metrics.points.at(-1)?.progress;
      values[0].textContent = progress == null ? (metrics.headless ? 'Unknown' : 'Pending') : progress + '%';
      if (!metrics.headless) values[2].textContent = usd(metrics.api_equivalent_usd);
      fill.style.width = (progress ?? 0) + '%';
      if (detail) {
        milestones.replaceChildren(...metrics.points.slice().reverse().map(point => {
          const li = element('li', '');
          li.append(element('b', '', point.progress + '%'));
          if (metrics.headless) li.append(element('span', '', 'Tick ' + point.tick));
          else li.append(element('span', '', point.actions + (point.actions === 1 ? ' action' : ' actions')),
            element('span', '', usd(point.api_equivalent_usd)));
          return li;
        }));
        if (!metrics.points.length) milestones.append(element('li', 'watch-empty', 'Waiting for native progress'));
      }
    }
    if (shownRows === batch) return;
    shownRows = batch;
    if (!detail) summary.textContent = latest ? '#' + latest.n + '  ' + description(latest) + ' · ' + latest.state : 'Waiting for first action';
  }
  function render() {
    const frame = timeline.current;
    controls.update();
    health();
    time.textContent = timeline.mode === 'paused' ? stepTime(timeline.at) : clock(timeline.at);
    if (following()) showActivity(data, rows);
    else showActivity(frame.data, frame.rows);
    draw(frame.image);
  }
  const frames = poll('frame', detail ? 125 : 750, image => {
    connected = true;
    if (!detail) { health(); draw(image); updateWaiting(); return; }
    timeline.append(elapsed(), image, data, rows);
    render();
  }, () => { connected = false; health(); });
  const actions = poll('actions', detail ? 125 : 1500, batch => {
    const recovered = !!signal.textContent;
    signal.textContent = '';
    const signature = JSON.stringify(batch);
    if (!recovered && signature === lastBatch) return;
    lastBatch = signature;
    rows = detail ? timedActions(batch.map(row => ({ ...row, at: Math.max(0, Date.parse(row.timestamp) - start),
      estimated: run.headless && row.stepMs > 0, received: row.received == null ? null : row.received - start }))) : batch;
    pacer?.observe(rows, elapsed());
    if (following()) showActivity(data, rows);
  }, () => {
    waiting.hidden = true;
    summary.textContent = signal.textContent = 'Action feed unavailable';
  });
  function refresh() {
    if (document.hidden || !visible) return;
    frames.refresh();
    actions.refresh();
  }
  document.addEventListener('visibilitychange', refresh);
  const timer = setInterval(() => { if (following()) time.textContent = clock(elapsed()); }, 1000);
  function stop() {
    stopped = true;
    clearInterval(timer);
    controls?.stop();
    updateLog?.stop();
    stats.remove();
    document.removeEventListener('visibilitychange', refresh);
    observer?.disconnect();
    actions.stop(); frames.stop();
  }
  function update(next) {
    data = next;
    if (following()) showActivity(data, rows);
    if (data.actions > (rows.at(-1)?.n ?? 0)) {
      signal.textContent = 'Refreshing actions…';
      refresh();
    }
  }
  return { root, stop, update };
}

function mount(params) {
  for (const href of ['./spectator.css', './watch.css']) {
    const style = document.createElement('link');
    style.rel = 'stylesheet'; style.href = href;
    document.head.append(style);
  }
  const panel = document.getElementById('live-panel');
  panel.className = 'watch-panel';
  const message = element('p', 'watch-message');
  const grid = element('div', 'watch-grid');
  panel.append(message, grid);
  const selected = params.get('watch'), gameId = params.get('game');
  let active = [], all = [];
  const screens = new Map();
  function draw(recordings) {
    const focused = !!selected;
    const game = focused ? all.find(item => item.run.id === selected)?.game : gameId && all[0]?.game;
    const id = gameId || game?.id;
    const count = focused ? undefined : recordings?.filter(row => row.playable !== false && (!id || row.game === id)).length;
    gameHeader(id, 'live', { focused, label: game?.label, count, live: active.length });
    grid.classList.toggle('focused', focused);
    const list = active.filter(item => !selected || item.run.id === selected);
    const ended = selected && !list.length;
    const final = ended ? all.find(item => item.run.id === selected) : null;
    message.textContent = ended ? 'Live feed ended. ' + (final ? 'Final measurements are available in Runs.' : 'Waiting for final evidence.')
      : !active.length ? 'No live runs. Start a game through ScummBench to watch it here.' : '';
    if (final?.run.headless) {
      message.textContent = 'Live feed ended. ';
      if (final.run.playable) {
        const replay = element('a', 'text-button', '▶ Play replay');
        replay.href = gameUrl(final.game.id, 'replays', selected);
        message.append(replay);
      } else message.append('No replay was saved.');
    }
    message.hidden = !message.textContent;
    for (const [id, screen] of screens) {
      if (!list.some(item => item.run.id === id)) {
        screen.stop(); screen.root.remove(); screens.delete(id);
      }
    }
    for (const item of list) {
      const id = item.run.id;
      if (!screens.has(id)) {
        const screen = watch(item, !!selected, id => location.assign(gameUrl(item.game.id, 'live', id)));
        screens.set(id, screen); grid.append(screen.root);
      }
      screens.get(id).update(item.run);
    }
  }
  const warning = element('p', 'watch-warning', 'Metrics could not refresh. Showing the last reading while reconnecting.');
  warning.hidden = true;
  panel.prepend(warning);
  return (data, sample, stale = false, recordings) => {
    warning.hidden = !stale;
    all = data.games.filter(game => !sample && (!gameId || game.id === gameId)).flatMap(game => game.benchmarks.flatMap(version => version.runs.map(run => ({ game, run }))));
    for (const row of recordings ?? []) {
      if (sample || !row.headless || (gameId && row.game !== gameId) || (!row.live && row.id !== selected)) continue;
      all.push({ game: { id: row.game, label: gameTitle(row.game) }, run: {
        ...row, label: row.agent, started_at: row.started, points: row.points ?? [], actions: row.actions ?? 0,
      } });
    }
    active = all.filter(item => item.run.live);
    draw(recordings);
  };
}

attachSpectator(mount);
attachComparison(comparison(document.getElementById('headless-runs')));

// This module is served only by the local dashboard. No pairing code goes
// into the ScummWEB link, the URL bar or the public results application.
document.getElementById('pair-player')?.addEventListener('click', async () => {
  const dialog = element('dialog', '');
  const header = element('div', 'dialog-heading');
  const close = element('button', 'text-button', 'Close');
  header.append(element('h2', '', 'Pair local player'), close);
  const info = element('p', '', 'Preparing a code…');
  info.setAttribute('role', 'status');
  dialog.setAttribute('aria-label', 'Pair local player');
  dialog.append(header, info);
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  close.onclick = () => dialog.close();
  dialog.showModal();
  async function post(action) {
    const response = await fetch('/api/library/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    if (!response.ok) throw Error('Unavailable');
    return response;
  }
  try {
    const { code, paired } = await (await post('pair')).json();
    info.textContent = 'Paste this code in ScummWEB under Manage library within five minutes. Pairing replaces the local selection and any previous connection. Only matching ZIPs and ISOs in your configured folder will be available.';
    const input = element('input', '');
    Object.assign(input, { value: code, readOnly: true, size: code.length + 2 });
    input.setAttribute('aria-label', 'Pairing code');
    input.onclick = () => input.select();
    const copy = element('button', 'text-button', 'Copy code');
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(code); copy.textContent = 'Copied'; }
      catch { input.select(); copy.textContent = 'Copy manually'; }
    };
    const link = document.getElementById('manage-games').cloneNode(false);
    link.removeAttribute('id');
    link.textContent = 'Open ScummWEB ↗';
    dialog.append(input, copy, element('p', ''), link);
    if (paired) {
      const revoke = element('button', 'text-button', 'Disconnect and clear selection');
      revoke.onclick = async () => {
        try {
          await post('revoke');
          dialog.close();
          window.dispatchEvent(new Event('focus'));
        } catch { info.textContent = 'Could not disconnect. Check access to the archive folder.'; }
      };
      dialog.append(revoke);
    }
  } catch { info.textContent = 'Check that your archive folder is connected and open the dashboard on 127.0.0.1.'; }
});
