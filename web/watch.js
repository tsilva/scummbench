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
  let buttons = 0;
  for (const row of result) {
    if (row.type !== 'mouse') continue;
    row.previousButtons = buttons;
    if (['done', 'replayed', 'submitted'].includes(row.state)) buttons = row.buttons;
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

// A step starts at seekAt. Retire it at the next step or at the receipt,
// never just because multiple unsampled submissions have the same timestamp.
export function completedSteps(rows, at) {
  const last = rows.at(-1);
  if (at >= (last.received ?? last.seekAt) && last.state !== 'submitted') return rows.length;
  let first = 0;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.seekAt <= at && (row.state !== 'submitted' || row.stepMs != null || row.received != null)) first = i;
  }
  return first;
}

// The list is chronological within each turn, newest turn first. Keep
// the paused list available after a jump so adjacent steps are still usable.
export function actionLog(log, jump) {
  const groups = new Map();
  let shown, pinned, pinnedAt, current, start, end, inspecting, position, wholeTurn;
  // Share one range between the row mask and the screen. Reuse it across
  // frames until the first visible action or the source turn changes.
  let source, offset;
  function highlight(items, first = 0) {
    if (source === items && offset === first) return;
    source = items;
    offset = first;
    update.selection = first ? items.slice(first) : items;
  }
  const available = row => row && row.seekAt >= start && row.seekAt <= end;
  function select(row, diagram = false) {
    if (!row || start > end) return;
    pinned = row;
    wholeTurn = diagram;
    // History may predate the first buffered frame. Keep the screen still
    // and make the diagram accessible without inventing a seek target.
    pinnedAt = available(row) ? row.seekAt : position;
    inspecting = groups.get(row.turn);
    highlight(inspecting.items, diagram ? 0 : inspecting.items.indexOf(row));
    jump(pinnedAt);
  }
  const steps = element('div', 'turn-steps');
  const prev = element('button', '', '‹'), next = element('button', '', '›');
  const caption = element('span', '');
  for (const [button, offset, label] of [[prev, -1, 'Previous action'], [next, 1, 'Next action']]) {
    button.setAttribute('aria-label', label);
    button.onclick = () => select(inspecting.items[inspecting.items.indexOf(pinned) + offset]);
  }
  steps.append(prev, caption, next);
  // Keep turn headers and their space in the scroll area. Only nearby open
  // turns need the buttons, icons and handlers for individual actions.
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const group = groups.get(Number(target.dataset.turn));
      if (group?.details !== target) continue;
      group.near = isIntersecting;
      render(group);
    }
  }, { root: log, rootMargin: '160px 0px' });

  function render(group) {
    const { details, list, items } = group;
    if (!details.open || (!group.near && !details.contains(document.activeElement))) {
      if (group.buttons) {
        list.replaceChildren();
        group.buttons = null;
      }
      return;
    }
    if (!group.buttons) {
      group.buttons = items.map((row, index) => {
        const li = element('li', ''), button = element('button', '');
        appendAction(button, row);
        button.onclick = () => select(row);
        li.append(button);
        list.append(li);
        return { button, row, index };
      });
    }
    for (const entry of group.buttons) {
      const { button, row } = entry;
      const mode = start > end ? 'waiting' : available(row) ? 'ready' : 'outside';
      if (entry.mode !== mode) {
        entry.mode = mode;
        button.disabled = mode === 'waiting';
        button.title = mode === 'waiting' ? 'Waiting for first frame' : mode === 'outside'
          ? 'Show remaining actions on the current frame'
          : 'Pause and show actions from ' + stepTime(row.seekAt) + (row.estimated ? ' (estimated)' : '');
      }
      const included = update.selection ? source === items && entry.index >= offset : row.n === current?.n;
      if (entry.included !== included) {
        entry.included = included;
        button.setAttribute('aria-pressed', included);
      }
      const selected = included && row.n === current?.n && !wholeTurn;
      if (entry.selected !== selected) {
        entry.selected = selected;
        if (selected) button.setAttribute('aria-current', 'time');
        else button.removeAttribute('aria-current');
      }
    }
  }

  function populate(rows) {
    const turns = Map.groupBy(rows, row => row.turn);
    for (const [turn, { details }] of groups) {
      if (turns.has(turn)) continue;
      observer.unobserve(details);
      details.remove();
      groups.delete(turn);
    }
    if (!rows.length) {
      log.replaceChildren(element('div', 'watch-empty', 'Waiting for first action'));
      return;
    }
    log.querySelector('.watch-empty')?.remove();
    let before = null;
    for (const [turn, items] of turns) {
      let group = groups.get(turn);
      if (!group) {
        const details = element('details', ''), summary = element('summary', ''), list = element('ol', '');
        const map = element('button', 'turn-map');
        map.setAttribute('aria-label', 'Show action diagram for turn ' + turn);
        summary.append(map);
        map.onclick = event => {
          event.preventDefault();
          details.open = true;
          select(group.items.findLast(available) ?? group.items.at(-1), true);
        };
        group = { details, summary, list, map };
        details.open = true;
        details.dataset.turn = turn;
        details.append(summary, list);
        details.ontoggle = () => render(group);
        details.addEventListener('focusin', () => render(group));
        groups.set(turn, group);
        log.insertBefore(details, before);
        observer.observe(details);
      }
      before = group.details;
      // A poll can replace the whole snapshot for a single new receipt.
      const signature = JSON.stringify(items);
      if (group.signature === signature) continue;
      group.signature = signature;
      group.items = items;
      group.buttons = null;
      group.list.replaceChildren();
      group.list.style.setProperty('--actions', items.length);
      const failed = items.filter(row => row.state === 'failed' || row.state === 'error').length;
      group.map.replaceChildren(element('b', '', 'Turn ' + turn),
        iconPath('M6 6h11a4 4 0 0 1 0 8H7a3 3 0 0 0 0 6h11m-3-3 3 3-3 3M8 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0'),
        element('small', '', items.length + (items.length === 1 ? ' action' : ' actions')),
        ...(failed ? [element('span', 'issue', failed + ' failed')] : []),
        element('time', '', actionTime(items[0].at)));
    }
  }

  function update(rows, at, isPaused, first, last, maxCompleted = Infinity) {
    position = at;
    if (pinned && (!isPaused || pinnedAt !== at || at < first || at > last)) {
      pinned = inspecting = null;
      wholeTurn = false;
      steps.remove();
    }
    if (!pinned && shown !== rows) {
      shown = rows;
      populate(rows);
    }
    start = first;
    end = last;
    if (!pinned) {
      const items = isPaused ? null : groups.get(shown.at(-1)?.turn)?.items;
      highlight(items, items ? Math.min(maxCompleted, completedSteps(items, at)) : 0);
    }
    // Playback and pointers also follow actions scrolled out of view.
    const previous = current;
    current = pinned ?? (Number.isFinite(maxCompleted) ? update.selection?.[0] : null);
    if (!current) {
      for (const row of shown) {
        if (row.seekAt <= at && (!current || row.seekAt >= current.seekAt)) current = row;
      }
    }
    if (previous?.turn !== current?.turn) {
      groups.get(previous?.turn)?.details.removeAttribute('data-current');
      groups.get(current?.turn)?.details.setAttribute('data-current', '');
    }
    for (const group of groups.values()) {
      const disabled = first > last;
      if (group.map.disabled !== disabled || !group.map.title) {
        group.map.disabled = disabled;
        group.map.title = disabled ? 'Waiting for first frame' : 'Pause and show the turn diagram';
      }
      const mapped = inspecting === group && wholeTurn;
      if (group.mapped !== mapped) {
        group.mapped = mapped;
        group.map.setAttribute('aria-pressed', mapped);
      }
      if (group.buttons || group.near) render(group);
    }
    if (inspecting) {
      const { details, items, list } = inspecting;
      if (steps.parentElement !== details) details.insertBefore(steps, list);
      const index = items.indexOf(pinned);
      prev.disabled = index === 0;
      next.disabled = index === items.length - 1;
      const label = !available(pinned) ? 'Turn footage unavailable · Current frame'
        : wholeTurn ? 'Dashed links · Solid drags' : (index + 1) + ' of ' + items.length + ' · ' + description(pinned);
      if (caption.textContent !== label) caption.textContent = label;
    }
    return current;
  }
  update.stop = () => observer.disconnect();
  return update;
}

export function description(row) {
  const title = actionName(row);
  if (row.x != null) return title + ' (' + row.x + ', ' + row.y + ')';
  if (row.ms != null) return 'Wait ' + row.ms / 1000 + 's';
  if (row.ticks != null) return 'Wait ' + row.ticks + ' ticks';
  if (row.id != null) return title + ' slot ' + row.id;
  return title;
}

// Raw mouse rows carry the full pressed-button mask, including on motion.
function mouseGesture({ buttons, previousButtons = 0, x }) {
  const names = mask => ['Left', 'Right', 'Middle'].filter((_, bit) => mask & (1 << bit)).join('+');
  const down = buttons & ~previousButtons, up = previousButtons & ~buttons;
  const kind = down ? 'press' : up ? 'release' : !buttons ? null : x == null ? 'hold' : 'drag';
  return { kind, button: names(down || up || buttons) };
}

export function mouseButtons(row) {
  const name = row.button ?? row.variant;
  if (name === 'right') return 2;
  if (name === 'middle') return 4;
  return name === 'left' || (row.type === 'click' && name !== 'menu') ? 1 : 0;
}

export function actionName(row) {
  const button = { 1: 'Left', 2: 'Right', 4: 'Middle' }[mouseButtons(row)];
  if (row.type === 'click') {
    if (row.variant === 'menu') return 'Hold menu';
    if (row.variant === 'double') return row.button ? button + ' Double Click' : 'Double Click';
    return button + (row.variant === 'long' ? ' Hold' : ' Click');
  }
  if (row.type === 'drag') return button ? button + ' Drag' : 'Drag';
  if (row.type === 'mouse') {
    const { kind, button } = mouseGesture(row);
    return kind ? button + ' ' + kind[0].toUpperCase() + kind.slice(1) : 'Move';
  }
  if (row.type === 'keyboard') return 'Typing';
  if (row.type === 'key') return 'Key press';
  return row.type[0].toUpperCase() + row.type.slice(1).replace('_', ' ');
}

const actionIcons = {
  click: 'M6 4l14 7-6 2 4 6-3 2-4-6-4 5z',
  wait: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  screenshot: 'M3 7h5l2-3h4l2 3h5v13H3zM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  key: 'M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M8 14h8',
  drag: 'M4 4h5v5H4zM9 9l11 11m-8 0h8v-8',
  pause: 'M8 5v14M16 5v14',
  resume: 'M6 4v16l13-8z',
  save: 'M3 15v6h18v-6M12 3v13m-5-5 5 5 5-5',
  load: 'M3 15v6h18v-6M12 16V3M7 8l5-5 5 5',
  unknown: 'M7 8a5 5 0 1 1 8 4q-3 1-3 4m0 4h.1',
};
export function actionIcon(type) {
  const key = { wait_ticks: 'wait', mouse: 'click', keyboard: 'key' }[type] ?? type;
  return iconPath(actionIcons[key] ?? 'M5 12h14m-6-6 6 6-6 6');
}

const playbackIcons = {
  Play: 'M6 4v16l14-8z',
  Pause: 'M5 4h5v16H5zM14 4h5v16h-5z',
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
  const marker = element('div', 'action-overlay');
  marker.setAttribute('aria-hidden', 'true');
  const glass = element('div', 'watch-glass');
  glass.append(video, marker);
  screen.append(glass);
  const main = element('div', 'watch-main');
  const metrics = element('div', run.headless ? 'watch-metrics headless' : 'watch-metrics');
  const labels = run.headless ? ['Progress', 'Actions', 'Turns'] : detail ? ['Progress', 'Total actions', 'Total API cost'] : ['Progress', 'Actions', 'Cumulative API cost'];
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
    stats.append(bar);
    if (replay) activity.append(stats);
    activity.append(activityViews(log, milestones, signal), signal, log, milestones);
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
    root.append(title, screen, metrics, bar, activity);
  }

  return { root, stats, screen, video, status, marker, time, values, fill, log, milestones, signal, summary };
}
