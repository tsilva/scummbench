import { attachSpectator } from './app.js';
import { gameUrl } from './library.js';
import { LiveResults } from './live-results.js';
import { usd } from './chart.js';

import { watchView, element, actionIcon, description } from './watch.js';

function elapsed(start) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(start)) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}
function watch(item, detail, select) {
  const { game, run } = item;
  const { root, screen, video, status, marker, time, values, fill, log, milestones, signal, summary } =
    watchView(game, run, { detail });
  time.textContent = elapsed(run.started_at);
  if (!detail) root.onclick = () => select(run.id);
  let rows = [], visible = detail, submitted = run.actions;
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
        return resource === 'frame' ? response.blob() : response.json();
      }, onData: consume, onError });
    poller.start({ immediate: true });
    return poller;
  }

  let drawing = false, stopped = false, hasFrame = false;
  function placeMarker() {
    const click = rows.findLast(row => row.type === 'click' && row.state === 'done');
    marker.hidden = !detail || !hasFrame || !click || !(click.x >= 0 && click.y >= 0
      && click.x < video.width && click.y < video.height);
    if (!marker.hidden) {
      marker.style.left = 100 * click.x / video.width + '%';
      marker.style.top = 100 * click.y / video.height + '%';
      marker.title = 'Last confirmed click · #' + click.n;
    }
  }
  function health(connected) {
    status.textContent = connected ? 'Live' : 'Reconnecting';
    status.classList.toggle('connected', connected);
  }
  const frames = poll('frame', detail ? 125 : 750, async blob => {
    if (drawing) return;
    drawing = true;
    try {
      const frame = await createImageBitmap(blob);
      try {
        if (stopped) return;
        if (video.width !== frame.width || video.height !== frame.height) {
          video.width = frame.width;
          video.height = frame.height;
          screen.style.setProperty('--frame-ratio', frame.width / frame.height);
          if (hasFrame) placeMarker();
        }
        video.getContext('2d').drawImage(frame, 0, 0);
        if (!hasFrame) { hasFrame = true; placeMarker(); }
        health(true);
      } finally { frame.close(); }
    } catch { health(false); } finally { drawing = false; }
  }, () => health(false));
  const actions = poll('actions', detail ? 500 : 1500, batch => {
    const recovered = !!signal.textContent;
    signal.textContent = '';
    if (!recovered && JSON.stringify(rows) === JSON.stringify(batch) && log.childNodes.length) return;
    rows = batch;
    const latest = rows.at(-1);
    values[1].textContent = Math.max(submitted, latest?.n ?? 0).toLocaleString();
    if (latest) summary.textContent = '#' + latest.n + '  ' + description(latest) + ' · ' + latest.state;
    if (!detail) return;
    const recent = [...rows].reverse();
    log.replaceChildren(...recent.map(row => {
      const li = element('li', '');
      const submitted = new Date(row.timestamp).toLocaleTimeString([], { hour12: false });
      li.append(element('small', '', '#' + row.n), element('small', 'watch-time', submitted),
        actionIcon(row.type), element('span', '', description(row)),
        element('small', 'receipt ' + row.state, row.state));
      return li;
    }));
    if (!rows.length) log.append(element('li', 'watch-empty', 'Waiting for first action'));
    placeMarker();
  }, () => { summary.textContent = signal.textContent = 'Action feed unavailable'; });
  function refresh() {
    if (document.hidden || !visible) return;
    frames.refresh();
    actions.refresh();
  }
  document.addEventListener('visibilitychange', refresh);
  const timer = setInterval(() => { time.textContent = elapsed(run.started_at); }, 1000);
  function stop() {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', refresh);
    observer?.disconnect();
    actions.stop(); frames.stop();
    status.textContent = 'Feed ended';
    status.classList.remove('connected');
    marker.hidden = true;
  }
  function update(data) {
    const progress = data.points.at(-1)?.progress;
    values[0].textContent = progress == null ? 'Pending' : progress + '%';
    submitted = data.actions;
    const latest = rows.at(-1)?.n ?? 0;
    values[1].textContent = Math.max(submitted, latest).toLocaleString();
    if (submitted > latest) {
      signal.textContent = 'Refreshing actions…';
      refresh();
    }
    values[2].textContent = usd(data.api_equivalent_usd);
    fill.style.width = (progress ?? 0) + '%';
    if (!detail) return;
    milestones.replaceChildren(...data.points.slice().reverse().map(point => {
      const li = element('li', '');
      li.append(element('b', '', point.progress + '%'), element('span', '', point.actions + (point.actions === 1 ? ' action' : ' actions')),
        element('span', '', usd(point.api_equivalent_usd)));
      return li;
    }));
    if (!data.points.length) milestones.append(element('li', 'watch-empty', 'Waiting for native progress'));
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
  function draw() {
    const focused = !!selected;
    document.body.classList.toggle('watching-run', focused);
    grid.classList.toggle('focused', focused);
    const list = active.filter(item => !selected || item.run.id === selected);
    const ended = selected && !list.length;
    const final = ended && all.find(item => item.run.id === selected);
    message.textContent = ended ? 'Live feed ended. ' + (final ? 'Final measurements are available in Runs.' : 'Waiting for final evidence.')
      : !active.length ? 'No live runs. Start a game through ScummBench to watch it here.' : '';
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
  return (data, sample, stale = false) => {
    warning.hidden = !stale;
    all = data.games.filter(game => !sample && (!gameId || game.id === gameId)).flatMap(game => game.benchmarks.flatMap(version => version.runs.map(run => ({ game, run }))));
    active = all.filter(item => item.run.live);
    draw();
  };
}

attachSpectator(mount);
