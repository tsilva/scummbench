import { liveDelay, liveRangeEnd, playStream, watchBuffering } from './stream.js';
import { actionOverlay } from './action-overlay.js';
import { usd } from './chart.js';
import { watchView, element, actionLog, timedActions, clock, stepTime, setPlaybackIcon } from './watch.js';
import { runId, maxIndex, openPublished, hex, parseIndex, position, through } from './replay-model.js';

import { local, gameHeader, gameTitle, gameUrl, recordings } from './library.js';
const $ = id => document.getElementById(id);
const requestedGame = new URLSearchParams(location.search).get('game');
$('about-button').onclick = () => $('about-dialog').showModal();
gameHeader(requestedGame, 'replays');
const liveOnly = !local && new URLSearchParams(location.search).has('live') && !new URLSearchParams(location.search).has('run');
const selected = new URLSearchParams(location.search).get('run');
const game = r => gameTitle(r.game);
let stopLog;
function player(initial, src, { source, count } = {}) {
  stopLog?.();
  let r = { ...initial, actions: timedActions(initial.actions) };
  const { root, stats, screen, video, status, time, values, fill, log, milestones, marker, signal } =
    watchView({ label: game(r) }, r, { detail: true, replay: true });
  const fromFile = count == null;
  gameHeader(r.game, 'replays', { focused: true, fromFile, count });
  $('banner').append(stats);
  document.title = game(r) + ' · Replay · ScummBench';
  $('recording-library').hidden = $('message').hidden = true;
  if (fromFile) {
    $('replays-link').textContent = 'All replays';
    $('replays-link').href = './replays.html';
    $('recordings').hidden = true;
  }
  $('playback').replaceChildren(root);
  status.textContent = source === 'observations' ? 'Saved observations only · Unverified' : r.finished ? 'Unverified replay' : 'Unverified snapshot';
  status.title = 'Recorded on the player’s machine. Replay data does not establish an official score.';
  const gap = element('div', 'gap', 'Frame unavailable');
  gap.hidden = true;
  const badge = element('div', 'video-buffering', 'Buffering video…');
  badge.setAttribute('role', 'status');
  screen.append(gap, badge);
  video.crossOrigin = 'anonymous';
  video.muted = video.playsInline = true;
  video.preload = 'metadata';
  const controls = element('div', 'controls');
  const play = element('button', 'play'), prev = element('button', 'step'), next = element('button', 'step');
  setPlaybackIcon(play, 'Play');
  setPlaybackIcon(prev, 'Previous action time');
  setPlaybackIcon(next, 'Next action time');
  const slider = element('input', ''), speed = element('select', '');
  const idle = element('input', ''), label = element('label', '');
  for (const [node, title] of [[slider, 'Playback position'], [speed, 'Playback speed']]) {
    node.title = title;
    node.setAttribute('aria-label', title);
  }
  idle.type = 'checkbox';
  label.append(idle, 'Skip idle');
  label.title = 'Skip unchanged scenes longer than five seconds';
  label.hidden = !r.idle.length;
  Object.assign(slider, { type: 'range', min: r.offset, max: r.duration, step: 1, value: r.offset });
  for (const rate of [.5, 1, 2, 4, 8, 16]) speed.add(new Option(rate + '×', rate, rate === 1, rate === 1));
  controls.append(play, prev, next, slider, speed, label);
  root.append(controls);
  const seek = ms => {
    video.currentTime = (Math.max(Number(slider.min), Math.min(ms, r.duration)) - r.offset) / 1000;
    render();
  };
  const button = row => {
    const li = element('li', ''), jump = element('button', '');
    jump.onclick = () => seek(row.at);
    jump.title = 'Jump to ' + clock(row.at);
    li.append(jump);
    return { li, jump };
  };
  let steps;
  function showSteps() {
    milestones.replaceChildren();
    steps = r.points.map(point => {
      const { li, jump } = button(point);
      jump.append(element('b', '', point.progress + '%'), element('small', '', clock(point.at)),
        element('span', '', '#' + point.actions), element('span', '', usd(point.cost)));
      milestones.append(li);
      return jump;
    });
    if (!steps.length) milestones.append(element('li', 'watch-empty', 'No progress recorded'));
  }
  showSteps();
  const updateLog = actionLog(log, at => { video.pause(); seek(at); });
  let overlay = actionOverlay(marker, r.stream?.base ? null : r.actions);
  const stopBuffering = watchBuffering(video, badge, gap);
  let stopStream;
  stopLog = () => { stopStream?.(); stopBuffering(); updateLog.stop(); };
  let lastRows, rows, at = r.offset, dragging = false;
  function syncSlider() {
    if (dragging) return;
    const live = r.stream && !r.finished && !video.paused && !video.seeking && video.playbackRate >= 1;
    slider.max = live ? liveRangeEnd(slider, at, r.duration) : r.duration;
    slider.min = r.offset + (r.stream?.start ?? 0) * 3000;
    slider.value = at;
  }
  function render() {
    at = video.ended ? r.duration : Math.min(r.duration, Math.round(video.currentTime * 1000) + r.offset);
    const state = position(r, at);
    syncSlider();
    time.textContent = video.paused ? stepTime(at) + ' / ' + stepTime(r.duration) : clock(at) + ' / ' + clock(r.duration);
    slider.setAttribute('aria-valuetext', time.textContent);
    values[0].textContent = state.progress == null ? 'Unknown' : state.progress + '%';
    values[1].textContent = state.count.toLocaleString();
    values[2].textContent = usd(state.cost);
    fill.style.width = (state.progress ?? 0) + '%';
    prev.disabled = !through(r.actions, at - 1) || at <= Number(slider.min);
    next.disabled = state.count === r.actions.length + (r.stream?.base ?? 0);
    steps.forEach((step, i) => step.classList.toggle('future', r.points[i].at > at));
    gap.hidden = !r.gaps.some(([start, end]) => at >= start && at < end);
    const key = state.count + ':' + state.recent.map(row => row.state).join(',');
    if (key !== lastRows) {
      lastRows = key;
      rows = state.recent.toReversed();
    }
    const current = updateLog(rows, at, video.paused, r.offset, r.duration);
    overlay(current, updateLog.selection, gap.hidden ? video.videoWidth : 0, video.videoHeight, !video.paused);
  }
  play.onclick = video.onclick = () => {
    if (!video.paused) return video.pause();
    if (video.ended) seek(Number(slider.min));
    video.play().catch(() => { signal.textContent = 'Could not play this video.'; });
  };
  prev.onclick = () => seek(r.actions[through(r.actions, at - 1) - 1]?.at ?? r.offset);
  next.onclick = () => seek(r.actions[through(r.actions, at)]?.at ?? r.duration);
  // Keep the pointer's time mapping stable through catalog and clock updates.
  slider.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    slider.setPointerCapture(event.pointerId);
    dragging = true;
  };
  slider.onlostpointercapture = () => {
    dragging = false;
    syncSlider();
  };
  slider.oninput = () => seek(slider.value === slider.max ? r.duration : Number(slider.value));
  speed.onchange = () => { video.playbackRate = Number(speed.value); };
  video.onplay = video.onpause = () => {
    setPlaybackIcon(play, video.paused ? 'Play' : 'Pause');
    render();
  };
  video.ontimeupdate = () => {
    render();
    if (idle.checked && !video.paused && !video.seeking) {
      const skip = r.idle.find(([start, end]) => start + 1000 < at && at < end - 500);
      if (skip) seek(skip[1] - 500);
    }
  };
  video.onloadedmetadata = () => {
    screen.style.setProperty('--frame-ratio', video.videoWidth / video.videoHeight);
    render();
  };
  video.onended = video.onseeked = render;
  video.onerror = () => {
    gap.hidden = false;
    gap.textContent = 'Replay video unavailable';
    play.disabled = true;
  };
  if (source === 'observations') status.title = 'Continuous playback unavailable. Showing the saved agent screenshots on the game clock.';
  if (r.stream) {
    const edge = element('button', '', 'Go live');
    edge.onclick = () => { seek(r.duration - liveDelay); video.play().catch(() => {}); };
    controls.append(edge);
    stopStream = playStream(video, initial, (next, message) => {
      status.textContent = message;
      if (!next) return;
      r = { ...next, actions: timedActions(next.actions) };
      edge.hidden = r.finished;
      label.hidden = !r.idle.length;
      overlay = actionOverlay(marker, r.stream.base ? null : r.actions);
      lastRows = null;
      showSteps();
      render();
    });
  } else video.src = src;
  if (local && source) video.play().catch(() => { /* The browser may require another click. */ });
  render();
}

$('open').onclick = () => $('file').click();
$('file').onchange = async () => {
  const file = $('file').files[0];
  if (!file) return;
  try {
    await openFile(file);
  } catch { $('message').textContent = 'Invalid or incomplete replay file.'; }
};

async function openFile(file, item, options) {
  const header = new DataView(await file.slice(0, 44).arrayBuffer());
  const length = header.getUint32(8);
  if (new TextDecoder().decode(header.buffer.slice(0, 8)) !== 'SCUMMR01' || length > maxIndex) throw new Error();
  const expected = hex(header.buffer.slice(12));
  const replay = await parseIndex(await file.slice(44, 44 + length).arrayBuffer(), expected);
  const video = file.slice(44 + length, undefined, 'video/mp4');
  if (video.size !== replay.size) throw new Error();
  if (item && (item.id !== replay.id || item.game !== replay.game)) throw new Error('Changed recording');
  player(replay, URL.createObjectURL(video), options);
}

let previousRows;
async function load() {
  const rows = (await recordings()).filter(row => row.playable !== false);
  if (!selected && JSON.stringify(rows) === previousRows) return;
  previousRows = JSON.stringify(rows);
  if (document.body.classList.contains('watching-run')) return;
  const item = selected && runId.test(selected) && rows.find(row => row.id === selected);
  const id = requestedGame || item?.game;
  const scoped = rows.filter(row => !id || row.game === id);
  const list = scoped.filter(row => !liveOnly || row.live).sort((a, b) =>
    Number(!!b.live) - Number(!!a.live) || b.started.localeCompare(a.started));
  gameHeader(id, liveOnly ? 'live' : 'replays', { count: scoped.length, live: scoped.filter(row => row.live).length });
  $('list-title').textContent = liveOnly ? 'Live now' : 'Recordings';
  const selector = $('recordings');
  selector.hidden = !list.length;
  selector.replaceChildren();
  $('list').replaceChildren();
  selector.add(new Option('All replays', ''));
  selector.onchange = () => location.assign(gameUrl(id, 'replays', selector.value));
  $('message').textContent = list.length ? '' : liveOnly ? 'No live runs right now.' : local ? 'No recordings yet.' : 'No replays published yet.';
  for (const row of list) {
    const label = row.headless ? row.agent + ' · #' + row.id.slice(0, 8) + ' · ' + new Date(row.started).toLocaleString()
      : (row.agent || '#' + row.id.slice(0, 8)) + ' · ' + row.started.slice(0, 10);
    selector.add(new Option(label, row.id));
    const group = element('div', 'recording');
    const link = element('a', 'replay-row');
    link.href = gameUrl(row.game, 'replays', row.id);
    link.append(element('strong', '', game(row)), element('span', 'muted', label));
    if (row.duration) link.append(element('span', '', clock(row.duration)));
    link.append(element('b', '', row.live && !local ? 'Watch live ↗' : row.headless ? '▶ Play' : row.finished === false ? 'Watch snapshot ↗' : 'Watch replay ↗'));
    group.append(link);
    if (local) {
      const download = element('a', 'download', 'Download ↓');
      download.href = './api/replays/' + row.id + '.scummreplay';
      group.append(download);
    }
    $('list').append(group);
  }
  if (!selected) return;
  if (!item || item.game !== id) throw new Error('Replay unavailable');
  selector.value = selected;
  $('recording-library').hidden = true;
  if (local) {
    $('message').textContent = item.headless ? 'Preparing headless replay… The first playback may take a moment.' : 'Preparing replay…';
    const response = await fetch('./api/replays/' + selected + '.scummreplay', { cache: 'no-store' });
    if (!response.ok) {
      $('recording-library').hidden = false;
      $('message').textContent = response.status === 409 ? await response.text() : 'This replay is unavailable.';
      return;
    }
    await openFile(await response.blob(), item, { source: response.headers.get('X-Replay-Source'), count: list.length });
  } else {
    $('message').textContent = 'Loading replay…';
    const entry = { ...item };
    delete entry.live;
    const { replay, src } = await openPublished(entry);
    player(replay, src, { count: list.length });
  }
}
async function refresh() {
  try { await load(); }
  catch {
    previousRows = undefined;
    $('recording-library').hidden = false;
    $('message').textContent = selected ? 'This replay is unavailable.' : local ? 'Local recordings are unavailable.' : 'Published replays are unavailable.';
  }
  if (!selected && !document.body.classList.contains('watching-run')) {
    setTimeout(() => {
      if (!document.hidden) refresh();
      else document.addEventListener('visibilitychange', refresh, { once: true });
    }, 5000);
  }
}
refresh();
