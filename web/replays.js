import { bindScrubber, livePlayback, playbackRates, liveRangeEnd, playStream, watchBuffering } from './stream.js';
import { actionOverlay, replayCursor } from './action-overlay.js';
import { runSuffix, usd } from './chart.js';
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
// Draw a seven-segment tape counter using the same clock as the sidebar.
const segments = ['M1 1h7', 'M9 2v6', 'M9 12v6', 'M1 19h7', 'M0 12v6', 'M0 2v6', 'M1 10h7'];
const digits = ['012345', '12', '01643', '01623', '5612', '05623', '056423', '012', '0123456', '015623']
  .map(indices => Array.from(indices, i => segments[i]).join(''));
function tapeCounter(deck) {
  const display = deck.querySelector('svg');
  const transport = display.querySelector('.transport'), face = display.querySelector('.digits');
  let previous, wasPaused;
  return (ms, paused) => {
    if (paused !== wasPaused) {
      transport.setAttribute('d', paused ? 'M2 3v14M7 3v14' : 'M1 3v14l10-7Z');
      wasPaused = paused;
    }
    const value = clock(ms);
    if (previous === value) return;
    previous = value;
    let x = 20;
    // Each digit uses its own origin so recordings over 99 hours still fit.
    const marks = Array.from(value, char => {
      const path = document.createElementNS(display.namespaceURI, 'path');
      path.setAttribute('transform', 'translate(' + x + ' 0)');
      path.setAttribute('d', char === ':' ? 'M0 6v1M0 13v1' : digits[char]);
      x += char === ':' ? 5 : 14;
      return path;
    });
    face.replaceChildren(...marks);
    display.setAttribute('viewBox', '0 0 ' + x + ' 20');
  };
}

let stopLog;
function player(initial, src, { source, count } = {}) {
  stopLog?.();
  let r = { ...initial, actions: timedActions(initial.actions) };
  const { root, screen, video, status, time, values, fill, log, milestones, marker, signal } =
    watchView({ label: game(r) }, r, { detail: true, replay: true });
  const fromFile = count == null;
  gameHeader(r.game, 'replays', { focused: true, fromFile, count });
  const identity = r.agent + runSuffix(r.agent, r.id);
  document.title = game(r) + ' · ' + identity + ' · ScummBench';
  $('recording-library').hidden = $('message').hidden = true;
  if (fromFile) {
    $('replays-link').textContent = 'All replays';
    $('replays-link').href = './replays.html';
  }
  $('recordings').hidden = true;
  $('playback').replaceChildren(root);
  status.textContent = source === 'observations' ? 'Saved observations only · Unverified' : r.finished ? 'Unverified replay' : 'Unverified snapshot';
  status.title = 'Recorded on the player’s machine. Replay data does not establish an official score.';
  const gap = element('div', 'gap', 'Frame unavailable');
  gap.hidden = true;
  const badge = element('div', '');
  badge.setAttribute('role', 'status');
  screen.append(gap, badge);
  video.crossOrigin = 'anonymous';
  video.muted = video.playsInline = true;
  video.preload = 'metadata';
  const unit = element('section', 'tape-player');
  const deck = $('vhs-deck').content.firstElementChild.cloneNode(true);
  const label = deck.querySelector('.tape-label');
  label.textContent = game(r);
  label.title = game(r) + ' · ' + identity;
  unit.setAttribute('aria-label', label.title);
  const counter = tapeCounter(deck);
  const play = deck.querySelector('.play'), prev = deck.querySelector('.previous'), next = deck.querySelector('.next');
  setPlaybackIcon(play, 'Play');
  setPlaybackIcon(prev, 'Previous action time');
  setPlaybackIcon(next, 'Next action time');
  const slider = deck.querySelector('input'), speed = deck.querySelector('select');
  slider.title = r.stream && !r.finished ? 'Seek to the end to follow live' : 'Playback position';
  Object.assign(slider, { min: r.offset, max: r.duration, value: r.offset });
  for (const rate of playbackRates) speed.add(new Option(rate + '×', rate, rate === 1, rate === 1));
  const idle = new Option('∞', 'idle');
  idle.title = 'Skip idle scenes at 1×';
  idle.setAttribute('aria-label', 'Infinity, skip idle scenes at normal speed');
  speed.add(idle);
  screen.replaceWith(unit);
  unit.append(screen, deck);
  const playback = livePlayback(video, r);
  const seek = (ms, follow = false) => {
    if (follow && r.stream && !r.finished) ms = playback.join(r);
    else playback.leave();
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
  const pointer = element('div', 'action-overlay');
  pointer.setAttribute('aria-hidden', 'true');
  marker.after(pointer);
  const cursor = replayCursor(pointer, video, () => r);
  let overlay = actionOverlay(marker, r.stream?.base ? null : r.actions);
  const stopBuffering = watchBuffering(video, badge, gap, () => r);
  let stopStream;
  stopLog = () => { stopStream?.(); stopBuffering(); updateLog.stop(); cursor(false); };
  const preview = bindScrubber(slider, ms => {
    const follow = r.stream && !r.finished && ms === Number(slider.max);
    seek(ms, follow);
    if (follow && video.paused) video.play().catch(() => {});
  }, render);
  let lastRows, rows, at = r.offset;
  function syncSlider() {
    const live = r.stream && !r.finished && !video.paused && !video.seeking && video.playbackRate >= 1;
    slider.max = live && !playback.following ? liveRangeEnd(slider, at, r.duration) : r.duration;
    slider.value = playback.following ? r.duration : at;
  }
  function render() {
    at = video.ended ? r.duration : Math.min(r.duration, Math.round(video.currentTime * 1000) + r.offset);
    const state = position(r, at);
    speed.disabled = playback.following;
    speed.value = String(playback.following ? video.playbackRate : playback.selected);
    speed.title = playback.following ? 'Following live. Rewind to restore your speed.' : 'Playback speed · ∞ skips recorded idle scenes';
    const target = preview();
    if (target == null) syncSlider();
    const format = video.paused || target != null ? stepTime : clock;
    time.textContent = format(target ?? at) + ' / ' + format(r.duration);
    slider.setAttribute('aria-valuetext', time.textContent);
    const fraction = (Number(slider.value) - r.offset) / (Number(slider.max) - r.offset || 1);
    slider.style.setProperty('--played', fraction * 100 + '%');
    counter(target ?? at, video.paused);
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
    updateLog(rows, at, video.paused, r.offset, r.duration);
    const diagram = video.paused ? updateLog.selection : null;
    overlay(null, diagram, gap.hidden ? video.videoWidth : 0, video.videoHeight);
    cursor(!diagram && gap.hidden && !video.error);
  }
  play.onclick = video.onclick = () => {
    if (!video.paused) return video.pause();
    if (video.ended) seek(Number(slider.min));
    video.play().catch(() => { signal.textContent = 'Could not play this video.'; });
  };
  prev.onclick = () => seek(r.actions[through(r.actions, at - 1) - 1]?.at ?? r.offset);
  next.onclick = () => seek(r.actions[through(r.actions, at)]?.at ?? r.duration);
  speed.onchange = () => playback.choose(speed.value === 'idle' ? 'idle' : Number(speed.value));
  video.onplay = video.onpause = () => {
    if (video.paused) playback.leave();
    setPlaybackIcon(play, video.paused ? 'Play' : 'Pause');
    render();
  };
  video.onwaiting = video.ontimeupdate = () => {
    render();
    const skip = preview() == null ? playback.idleTarget(at, r.idle) : undefined;
    if (skip != null) seek(skip);
  };
  video.onloadedmetadata = () => {
    screen.style.setProperty('--frame-ratio', video.videoWidth / video.videoHeight);
    render();
  };
  video.onended = video.onseeked = render;
  video.onerror = () => {
    cursor(false);
    gap.hidden = false;
    gap.textContent = 'Replay video unavailable';
    play.disabled = true;
  };
  if (source === 'observations') status.title = 'Continuous playback unavailable. Showing the saved agent screenshots on the game clock.';
  if (r.stream) {
    stopStream = playStream(video, initial, (next, message, live) => {
      status.classList.toggle('connected', live);
      status.textContent = message;
      if (!next) return stopBuffering.sync();
      r = { ...next, actions: timedActions(next.actions) };
      if (r.finished) playback.leave();
      stopBuffering.sync();
      if (r.finished) slider.title = 'Playback position';
      overlay = actionOverlay(marker, r.stream.base ? null : r.actions);
      lastRows = null;
      showSteps();
      render();
    }, playback);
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
  selector.hidden = Boolean(selected) || !list.length;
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
