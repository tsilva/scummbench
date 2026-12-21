import { attachSpectator } from './app.js';
import { LiveResults } from './live-results.js';
import { usd } from './chart.js';

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
function elapsed(start) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(start)) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}
function description(row) {
  const title = row.type[0].toUpperCase() + row.type.slice(1).replace('_', ' ');
  if (row.x != null) return title + ' (' + row.x + ', ' + row.y + ')';
  if (row.ms != null) return 'Wait ' + row.ms / 1000 + 's';
  if (row.ticks != null) return 'Wait ' + row.ticks + ' ticks';
  if (row.id != null) return title + ' slot ' + row.id;
  return title;
}

function watch(item, detail, select) {
  const { game, run } = item;
  const root = element(detail ? 'article' : 'button', detail ? 'watch-detail' : 'watch-card');
  if (!detail) root.onclick = () => select(run.id);
  const title = element('div', 'watch-title');
  const identity = element('div', 'watch-id');
  identity.append(element('strong', '', game.label),
    element('span', '', [run.label, run.agent_version, '#' + run.id.slice(0, 8)].filter(Boolean).join(' · ')));
  const time = element('span', 'watch-clock', elapsed(run.started_at));
  title.append(identity, time);
  const screen = element('div', 'watch-screen');
  const video = element('canvas', 'watch-video');
  video.setAttribute('aria-label', 'Live gameplay for ' + game.label);
  const status = element('span', 'watch-state', 'Connecting');
  const marker = element('span', 'watch-click');
  marker.hidden = true;
  screen.append(video, status, marker);
  const main = element('div', 'watch-main');
  const metrics = element('div', 'watch-metrics');
  const values = ['Progress', 'Actions', 'Cumulative API cost'].map(label => {
    const field = element('span', ''), value = element('b', '');
    field.append(element('small', '', label), value);
    metrics.append(field);
    return value;
  });
  const bar = element('div', 'watch-progress'), fill = element('div', '');
  bar.append(fill);
  const log = element('ol', 'watch-log'), milestones = element('ol', 'watch-milestones');
  const activity = element('div', 'watch-activity');
  const summary = element('span', '', 'Waiting for first action');
  const signal = element('small', 'watch-signal');
  if (detail) {
    activity.append(metrics, bar, element('h2', '', 'Progress milestones'), milestones,
      element('h2', '', 'Recent actions'), signal, log);
    main.append(screen, activity);
    root.append(title, main);
  } else {
    activity.append(summary, element('b', '', 'Watch ↗'));
    root.append(title, screen, metrics, bar, activity);
  }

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
          screen.style.aspectRatio = frame.width + '/' + frame.height;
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
      li.append(element('small', '', '#' + row.n), element('small', 'watch-time', submitted), element('span', '', description(row)),
        element('small', 'receipt ' + row.state, row.state));
      return li;
    }));
    if (!rows.length) log.append(element('li', '', 'Waiting for first action'));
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
      li.append(element('b', '', point.progress + '%'), element('span', '', point.actions + ' actions'),
        element('span', '', usd(point.api_equivalent_usd)));
      return li;
    }));
    if (!data.points.length) milestones.append(element('li', '', 'Waiting for native progress'));
  }
  return { root, stop, update };
}

function mount(params) {
  const style = document.createElement('link');
  style.rel = 'stylesheet'; style.href = './spectator.css';
  document.head.append(style);
  const main = document.querySelector('main');
  const results = element('div', 'results-panel');
  results.append(...main.children);
  const nav = element('nav', 'watch-nav');
  const live = element('button', '', 'Live runs'), history = element('button', '', 'Results');
  nav.append(live, history);
  const panel = element('section', 'watch-panel');
  const back = element('button', 'text-button', '← All live runs');
  const message = element('p', 'watch-message');
  const grid = element('div', 'watch-grid');
  panel.append(back, message, grid);
  main.append(nav, panel, results);
  let page = params.has('watch') ? 'live' : params.has('game') || params.has('benchmark') ? 'results' : null;
  let active = [], selected = params.get('watch') || undefined, all = [], lastMode, demo;
  const screens = new Map();
  function show(view, id) { page = view; selected = id; draw(); }
  back.onclick = live.onclick = () => show('live');
  history.onclick = () => show('results');
  function draw() {
    const watching = !demo && (page === 'live' || (!page && active.length > 0));
    const url = new URL(location.href);
    if (watching) url.searchParams.set('watch', selected ?? '');
    else url.searchParams.delete('watch');
    if (url.href !== location.href) window.history.replaceState(null, '', url);
    nav.hidden = demo;
    live.textContent = 'Live runs (' + active.length + ')';
    live.setAttribute('aria-pressed', watching);
    history.setAttribute('aria-pressed', !watching);
    panel.hidden = !watching; results.hidden = watching;
    back.hidden = !selected;
    grid.classList.toggle('focused', !!selected);
    const list = watching ? active.filter(item => !selected || item.run.id === selected) : [];
    const ended = selected && !list.length;
    const final = ended && all.find(item => item.run.id === selected);
    message.textContent = ended ? 'Live feed ended. ' + (final ? 'Final measurements are available in Results.' : 'Waiting for final evidence.')
      : !active.length ? 'No live runs. Start a game through ScummBench to watch it here.' : '';
    message.hidden = !message.textContent;
    for (const [id, screen] of screens) {
      if (lastMode !== selected || !list.some(item => item.run.id === id)) {
        screen.stop(); screen.root.remove(); screens.delete(id);
      }
    }
    lastMode = selected;
    for (const item of list) {
      const id = item.run.id;
      if (!screens.has(id)) {
        const screen = watch(item, !!selected, id => show('live', id));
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
    demo = sample;
    all = data.games.flatMap(game => game.benchmarks.flatMap(version => version.runs.map(run => ({ game, run }))));
    active = all.filter(item => item.run.live);
    draw();
  };
}

attachSpectator(mount);
