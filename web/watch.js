export function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
export function description(row) {
  const title = row.type[0].toUpperCase() + row.type.slice(1).replace('_', ' ');
  if (row.x != null) return title + ' (' + row.x + ', ' + row.y + ')';
  if (row.ms != null) return 'Wait ' + row.ms / 1000 + 's';
  if (row.ticks != null) return 'Wait ' + row.ticks + ' ticks';
  if (row.id != null) return title + ' slot ' + row.id;
  return title;
}

const actionIcons = {
  click: 'M6 4l14 7-6 2 4 6-3 2-4-6-4 5z',
  wait: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  screenshot: 'M3 7h5l2-3h4l2 3h5v13H3zM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  key: 'M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M8 14h8',
};
export function actionIcon(type) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(icon.namespaceURI, 'path');
  path.setAttribute('d', actionIcons[type === 'wait_ticks' ? 'wait' : type] ?? 'M5 12h14m-6-6 6 6-6 6');
  icon.append(path);
  return icon;
}

function activityViews(log, milestones, signal) {
  const controls = element('div', 'watch-views');
  const actions = element('button', '', 'Recent actions');
  const progress = element('button', '', 'Milestones');
  controls.append(actions, progress);
  function show(list) {
    actions.setAttribute('aria-pressed', list === log);
    progress.setAttribute('aria-pressed', list === milestones);
    log.hidden = signal.hidden = list !== log;
    milestones.hidden = list !== milestones;
  }
  for (const [button, list] of [[actions, log], [progress, milestones]]) {
    list.tabIndex = 0;
    list.setAttribute('aria-label', button.textContent);
    button.onclick = () => show(list);
  }
  show(log);
  return controls;
}

export function watchView(game, run, { detail, replay = false }) {
  const root = element(detail ? 'article' : 'button', detail ? 'watch-detail' : 'watch-card');
  const title = element('div', 'watch-title');
  const identity = element('div', 'watch-id');
  identity.append(element(detail ? 'h1' : 'strong', '', game.label),
    element('span', '', [run.label, run.agent_version, '#' + run.id.slice(0, 8)].filter(Boolean).join(' · ')));
  const time = element('span', 'watch-clock', '');
  title.append(identity);
  const screen = element('div', 'watch-screen');
  const video = element(replay ? 'video' : 'canvas', 'watch-video');
  video.setAttribute('aria-label', (replay ? 'Recorded gameplay for ' : 'Live gameplay for ') + game.label);
  const status = element('span', 'watch-state', 'Connecting');
  const marker = element('span', 'watch-click');
  marker.hidden = true;
  screen.append(video, marker);
  if (detail) title.append(status);
  else screen.append(status);
  title.append(time);
  const main = element('div', 'watch-main');
  const metrics = element('div', 'watch-metrics');
  const labels = detail ? ['Progress', 'Total actions', 'Total API cost'] : ['Progress', 'Actions', 'Cumulative API cost'];
  const values = labels.map(label => {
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
    activity.append(metrics, bar, activityViews(log, milestones, signal), signal, log, milestones);
    main.append(screen, activity);
    root.append(title, main);
  } else {
    activity.append(summary, element('b', '', 'Watch ↗'));
    root.append(title, screen, metrics, bar, activity);
  }

  return { root, screen, video, status, marker, time, values, fill, log, milestones, signal, summary };
}
