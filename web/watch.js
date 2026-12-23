export function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
export function clock(ms) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
}

export function actionTime(ms) {
  if (!Number.isFinite(ms)) return 'Unknown';
  const s = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(s / 3600), minutes = Math.floor(s / 60) % 60;
  return (hours ? hours + 'h ' : '') + (hours || minutes ? minutes + 'm ' : '') + s % 60 + 's';
}

const receipts = {
  done: '✅', submitted: '⏳', replayed: '🔁', skipped: '⏭️',
  stopped: '🛑', failed: '❌', error: '⚠️', unknown: '❔',
};
export function stepTime(ms) {
  const whole = clock(ms);
  return (ms < 3600000 ? whole.slice(3) : whole) + '.' + String(Math.floor(ms / 10) % 100).padStart(2, '0');
}

// Keep submission and receipt times intact for metrics. Older recordings
// identify a batch only by the exact (unrounded) submission timestamp.
export function timedActions(rows) {
  const result = [];
  let turn = 0;
  for (let first = 0; first < rows.length;) {
    const head = rows[first];
    turn = head.turn ?? turn + 1;
    let end = first + 1;
    while (end < rows.length && rows[end].turn === head.turn && rows[end].at === head.at) end++;
    // Interpolate unsampled steps only between known boundaries. Reserve
    // requested waits first, then share remaining time between other inputs.
    for (let i = first; i < end;) {
      const start = head.at + (rows[i].stepMs ?? 0);
      let next = i + 1;
      while (next < end && rows[next].stepMs == null) next++;
      const stop = next < end ? head.at + rows[next].stepMs : head.received ?? rows[end]?.at;
      const span = Math.max(0, (stop ?? start) - start);
      let waits = 0, inputs = 0;
      for (let j = i; j < next; j++) {
        if (rows[j].type === 'wait' && rows[j].ms > 0) waits += rows[j].ms;
        else inputs++;
      }
      // In compressed batches leave room for each input, even when the
      // requested waits alone would fill the entire interval.
      const perInput = inputs ? Math.max(Math.min(10, span / (next - i)), (span - waits) / inputs) : 0;
      const waitScale = waits ? Math.min(1, (span - inputs * perInput) / waits) : 0;
      let cursor = start;
      for (let j = i; j < next; j++) {
        const row = rows[j];
        result.push({ ...row, turn, lastInTurn: rows[end - 1].n, seekAt: Math.round(cursor),
          estimated: j > i || row.estimated === true });
        cursor += row.type === 'wait' && row.ms > 0 ? waitScale * row.ms : perInput;
      }
      i = next;
    }
    first = end;
  }
  return result;
}

function appendAction(target, row) {
  const receipt = element('small', 'receipt', receipts[row.state] ?? receipts.unknown);
  receipt.title = row.state;
  receipt.setAttribute('role', 'img');
  receipt.setAttribute('aria-label', row.state);
  const time = element('time', '', (row.estimated ? '≈' : '') + stepTime(row.seekAt));
  target.append(element('small', '', '#' + row.n), actionIcon(row.type),
    element('span', '', description(row)), time, receipt);
}

// The list is chronological within each turn, newest turn first. Keep
// the paused list available after a jump so adjacent steps are still usable.
export function actionLog(log, jump) {
  const groups = new Map();
  let shown, pinned, selected, buttons = [];
  function populate(rows) {
    const turns = Map.groupBy(rows, row => row.turn);
    for (const [turn, details] of groups) {
      if (turns.has(turn)) continue;
      details.remove();
      groups.delete(turn);
    }
    buttons = [];
    if (!rows.length) {
      log.replaceChildren(element('div', 'watch-empty', 'Waiting for first action'));
      return;
    }
    log.querySelector('.watch-empty')?.remove();
    let before = null;
    for (const [turn, items] of turns) {
      let details = groups.get(turn);
      if (!details) {
        details = element('details', '');
        details.open = true;
        details.append(element('summary', ''), element('ol', ''));
        groups.set(turn, details);
        log.insertBefore(details, before);
      }
      before = details;
      const [summary, list] = details.children;
      const failed = items.filter(row => row.state === 'failed' || row.state === 'error').length;
      summary.replaceChildren(element('b', '', 'Turn ' + turn),
        element('small', '', items.length + (items.length === 1 ? ' action' : ' actions')),
        ...(failed ? [element('span', 'issue', failed + ' failed')] : []),
        element('time', '', actionTime(items[0].at)));
      list.replaceChildren(...items.map(row => {
        const li = element('li', ''), button = element('button', '');
        appendAction(button, row);
        button.onclick = () => {
          pinned = row;
          jump(row.seekAt);
        };
        buttons.push({ button, row });
        li.append(button);
        return li;
      }));
    }
  }
  return (rows, at, paused, start, end) => {
    if (!paused || pinned?.seekAt !== at) pinned = null;
    if (!pinned && shown !== rows) {
      shown = rows;
      populate(rows);
      selected = null;
    }
    let current;
    for (const entry of buttons) {
      const { button, row } = entry;
      const available = row.seekAt >= start && row.seekAt <= end;
      const mode = !paused ? 'playing' : !available ? 'unavailable' : 'ready';
      if (entry.mode !== mode) {
        entry.mode = mode;
        button.disabled = mode !== 'ready';
        button.title = !paused ? 'Pause to jump to this action' : !available ? 'Outside available footage'
          : 'Jump to ' + stepTime(row.seekAt) + (row.estimated ? ' (estimated)' : '');
      }
      if (pinned ? pinned.n === row.n : row.seekAt <= at && (!current || row.seekAt >= current.row.seekAt)) current = entry;
    }
    if (selected !== current) {
      selected?.button.removeAttribute('aria-current');
      selected = current;
      selected?.button.setAttribute('aria-current', 'time');
    }
    return selected?.row;
  };
}

export function description(row) {
  const title = row.type[0].toUpperCase() + row.type.slice(1).replace('_', ' ');
  if (row.type === 'mouse') {
    const buttons = ['Left', 'Right', 'Middle'].filter((_, bit) => row.buttons & (1 << bit));
    return (buttons.join('+') || (row.x == null ? 'Release' : 'Move')) + (row.x == null ? '' : ' (' + row.x + ', ' + row.y + ')');
  }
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
function actionIcon(type) {
  const key = { wait_ticks: 'wait', mouse: 'click', keyboard: 'key' }[type] ?? type;
  return iconPath(actionIcons[key] ?? 'M5 12h14m-6-6 6 6-6 6');
}

const playbackIcons = {
  Play: 'M6 4v16l14-8z',
  Pause: 'M5 4h5v16H5zM14 4h5v16h-5z',
  'Go live': 'M11 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0M8 8a5.66 5.66 0 0 0 0 8M16 8a5.66 5.66 0 0 1 0 8M5 5a9.9 9.9 0 0 0 0 14M19 5a9.9 9.9 0 0 1 0 14',
  'Previous action time': 'M5 5h2v14H5zM19 5v14L8 12z',
  'Next action time': 'M17 5h2v14h-2zM5 5v14l11-7z',
};
export function setPlaybackIcon(button, label) {
  if (button.title === label) return;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.replaceChildren(iconPath(playbackIcons[label]));
}

function iconPath(d) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(icon.namespaceURI, 'path');
  path.setAttribute('d', d);
  icon.append(path);
  return icon;
}

function activityViews(log, milestones, signal) {
  const controls = element('div', 'watch-views');
  const actions = element('button', '', 'Actions');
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
  const time = element('span', 'watch-clock', '');
  const screen = element('div', 'watch-screen');
  const video = element(replay ? 'video' : 'canvas', 'watch-video');
  video.setAttribute('aria-label', (replay ? 'Recorded gameplay for ' : 'Live gameplay for ') + game.label);
  const status = element('span', 'watch-state', 'Connecting');
  const marker = element('span', 'watch-click');
  marker.hidden = true;
  screen.append(video, marker);
  const main = element('div', 'watch-main');
  const metrics = element('div', 'watch-metrics');
  const labels = run.headless ? ['Turns', 'Actions', 'Mode'] : detail ? ['Progress', 'Total actions', 'Total API cost'] : ['Progress', 'Actions', 'Cumulative API cost'];
  const values = labels.map(label => {
    const field = element('span', ''), value = element('b', '');
    field.append(element('small', '', label), value);
    metrics.append(field);
    return value;
  });
  const bar = element('div', 'watch-progress'), fill = element('div', '');
  bar.append(fill);
  const log = element('div', 'watch-log'), milestones = element('ol', 'watch-milestones');
  log.setAttribute('role', 'region');
  const activity = element('div', 'watch-activity');
  const summary = element('span', '', 'Waiting for first action');
  const signal = element('small', 'watch-signal');
  const stats = element('div', 'watch-stats');
  if (detail) {
    const state = element('div', 'watch-session');
    state.append(status, time);
    stats.append(state, metrics);
    if (run.headless) {
      log.tabIndex = 0;
      log.setAttribute('aria-label', 'Recent actions');
      activity.append(signal, log);
    } else {
      stats.append(bar);
      activity.append(activityViews(log, milestones, signal), signal, log, milestones);
    }
    main.append(screen, activity);
    root.append(main);
  } else {
    const title = element('div', 'watch-title');
    const identity = element('div', 'watch-id');
    identity.append(element('strong', '', game.label),
      element('span', '', [run.label, run.agent_version, '#' + run.id.slice(0, 8)].filter(Boolean).join(' · ')));
    title.append(identity, time);
    screen.append(status);
    activity.append(summary, element('b', '', 'Watch ↗'));
    root.append(title, screen, metrics, ...(run.headless ? [] : [bar]), activity);
  }

  return { root, stats, screen, video, status, marker, time, values, fill, log, milestones, signal, summary };
}
