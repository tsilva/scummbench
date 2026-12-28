import { broadcasting, historyParts, mediaPart, openPublished, publishedReplays, streamIndex, hex, through } from './replay-model.js';

const secondsPerPart = 3, group = 4;
const liveDelay = 2 * secondsPerPart * 1000;
export const playbackRates = [.5, 1, 2, 4, 8, 16];

// At high rates the browser can run out of frames before currentTime
// reaches duration. Only treat this as the edge if the tail has arrived.
function atEdge(video, replay) {
  const end = (replay.duration - replay.offset) / 1000;
  const left = end - video.currentTime;
  return !video.seeking && (left <= 0.001 || (video.readyState < 3 && left <= Math.max(0.125, video.playbackRate / 12)
    && video.buffered && buffered(video.buffered, video.currentTime, end)));
}

// Pin the opening position once. A faster publisher can move ahead while
// the viewer loads the first chunks or watches at their preferred rate.
export function livePlayback(video, initial) {
  const initialEnd = (initial.duration - initial.offset) / 1000;
  let startAt = initial.stream && !initial.finished
    ? Math.max(initial.stream.start * secondsPerPart, initialEnd - liveDelay / 1000)
    : null;
  let following = false, selected = 1;
  function apply() {
    const rate = following ? playbackRates.at(-1) : selected === 'idle' ? 1 : selected;
    if (video.defaultPlaybackRate !== rate) video.defaultPlaybackRate = rate;
    if (video.playbackRate !== rate) video.playbackRate = rate;
  }
  apply();
  return {
    get startAt() { return startAt; },
    startIfReady(ranges) {
      if (startAt == null || !buffered(ranges, startAt, initialEnd)) return;
      video.currentTime = startAt;
      startAt = null;
      video.play().catch(() => {});
    },
    get following() { return following; },
    get selected() { return selected; },
    choose(mode) { selected = mode; apply(); },
    idleTarget(at, ranges) {
      if (following || selected !== 'idle' || video.paused || video.seeking) return;
      const span = ranges.find(([start, end]) => start + 1000 < at && at < end - 500);
      if (span) return span[1] - 500;
    },
    leave() { startAt = null; following = false; apply(); },
    join(replay) {
      startAt = null;
      following = true;
      apply();
      // Start close enough to catch up in a fraction of a second. Avoid
      // rewinding if the viewer is already in the last two chunks.
      return Math.max(replay.duration - liveDelay, replay.offset + video.currentTime * 1000);
    }
  };
}

// A batch of new chunks should not pull the thumb backwards during normal
// playback. Grow the displayed range as far as the previous fraction allows.
export function liveRangeEnd(slider, at, duration) {
  const start = Number(slider.min), end = Number(slider.max), last = Number(slider.value);
  if (last <= start || at < last || duration <= end) return duration;
  return Math.min(duration, start + Math.floor((at - start) * (end - start) / (last - start)));
}

// Pointer drags preview a timestamp. Only release should interrupt decoding.
// Keyboard navigation and assistive inputs still seek immediately.
export function bindScrubber(slider, seek, render) {
  let pointer, target;
  slider.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    slider.setPointerCapture(event.pointerId);
    pointer = event.pointerId;
  };
  slider.onkeydown = event => {
    if (event.key === 'End' && pointer == null && slider.value === slider.max) {
      event.preventDefault();
      seek(Number(slider.max));
    }
  };
  slider.oninput = () => {
    if (pointer == null) return seek(Number(slider.value));
    target = Number(slider.value);
    render();
  };
  slider.onpointercancel = slider.onlostpointercapture = slider.onpointerup = event => {
    if (event.pointerId !== pointer) return;
    // A click at the maximum may produce no input event if already caught up.
    const position = target ?? (event.type === 'pointerup' && slider.value === slider.max ? Number(slider.max) : null);
    pointer = target = undefined;
    if (position == null || event.type === 'pointercancel') render();
    else seek(position);
  };
  return () => pointer == null ? null : target ?? Number(slider.value);
}

// A stalled download can be harmless while the decoder still has frames.
// Ignore brief transitions during seeks and recheck readiness before showing.
export function watchBuffering(video, badge, gap, replay = () => null) {
  const events = ['play', 'waiting', 'seeking', 'seeked', 'timeupdate', 'playing', 'canplay', 'pause', 'ended', 'error', 'emptied'];
  let timer, pending;
  function state() {
    if (video.paused || video.ended || video.error || !gap.hidden || video.readyState >= 3) return;
    const r = replay();
    if (r?.stream && atEdge(video, r)) {
      if (!r.finished && broadcasting(r.stream)) return 'live';
      return;
    }
    return 'buffering';
  }
  function sync() {
    const next = state();
    if (pending === next) return;
    clearTimeout(timer);
    pending = next;
    badge.hidden = true;
    if (!next) return;
    // Each new condition gets its own delay. A new chunk can arrive while
    // we're waiting at the edge and be ready before a spinner is warranted.
    timer = setTimeout(() => {
      if (state() !== next) return sync();
      badge.className = next === 'live' ? 'video-live-wait' : 'video-buffering';
      badge.textContent = next === 'live' ? 'Live · Waiting for next action' : 'Buffering video…';
      badge.hidden = false;
    }, 250);
  }
  badge.hidden = true;
  for (const event of events) video.addEventListener(event, sync);
  return Object.assign(() => {
    clearTimeout(timer);
    for (const event of events) video.removeEventListener(event, sync);
  }, { sync });
}

// Merge adjacent or overlapping timeline windows, never the media bytes.
export function extendStream(old, next) {
  if (next.finished) return next;
  if (next.stream.start > old.stream.start + old.stream.chunks.length) throw new Error('Missing stream history');
  const start = Math.min(next.stream.start, old.stream.start);
  const chunks = start < next.stream.start
    ? old.stream.chunks.slice(start - old.stream.start, next.stream.start - old.stream.start).concat(next.stream.chunks)
    : next.stream.chunks;
  const at = next.offset + start * secondsPerPart * 1000;
  // Use fresh receipts for overlapping actions. Keep up to 80 preceding
  // actions for the log, unless the publisher has advanced past a missing batch.
  const cut = next.stream.base - old.stream.base;
  const from = Math.max(0, through(old.actions, at - 1) - 80);
  const prior = cut > 0 && cut <= old.actions.length ? old.actions.slice(from, cut) : [];
  const recent = (before, after) => before.filter((row, i) =>
    (before[i + 1]?.at ?? Infinity) >= at && row.at < (after[0]?.at ?? Infinity)).concat(after);
  const ranges = (before, after) => before.filter(([a, b]) => b >= at && a < (after[0]?.[0] ?? Infinity)).concat(after);
  const pointer = next.pointer && (old.pointer ?? []).slice(0,
    through(old.pointer ?? [], (next.pointer[0]?.at ?? Infinity) - 1)).concat(next.pointer);
  return { ...next, stream: { ...next.stream, start, chunks, base: next.stream.base - prior.length },
    ...(pointer && { pointer }),
    actions: prior.concat(next.actions), points: recent(old.points, next.points), usage: recent(old.usage, next.usage),
    idle: ranges(old.idle, next.idle), gaps: ranges(old.gaps, next.gaps) };
}

function matchesHistory(latest, prior, duration) {
  return !prior.finished && prior.duration === duration &&
    ['id', 'game', 'video', 'started', 'offset'].every(key => prior[key] === latest[key]);
}

// A suspended tab may miss both published groups. Work backwards in
// bounded batches, keeping the cursor if the gap spans several polls.
export async function recoverStream(old, { cursor, replay }, stopped, read = streamIndex) {
  const end = old.stream.start + old.stream.chunks.length;
  for (let i = 0; i < 8 && cursor.stream.start > end; i++) {
    const prior = await read(cursor.stream.previous);
    if (stopped()) return;
    if (!matchesHistory(old, prior, cursor.duration - 3000)) throw new Error('Invalid stream history');
    replay = extendStream(prior, replay);
    cursor = prior;
  }
  return { cursor, replay };
}

// Keep the live catalog head independent of the window being decoded.
// Each complete pair of keyframe groups has an immutable timeline index.
export function rewindHistory(initial, read = streamIndex) {
  const pages = new Map();
  let cursor = initial, legacy = initial, cached;
  return async (latest, seconds, signal) => {
    const { start, history } = latest.stream;
    if (latest.finished || seconds >= start * secondsPerPart) return latest;
    const first = Math.floor(seconds / ((history ? historyParts : group) * secondsPerPart));
    if (cached?.latest === latest && cached.first === first && cached.signal === signal) return cached.view;
    let view;
    if (history) {
      // Include up to 72s of lookahead, regardless of how late we joined.
      const end = Math.min(first + 4, Math.ceil(start / historyParts));
      const windows = [];
      for (let i = first; i < end; i++) {
        const token = history[i];
        if (!pages.has(token) || pages.get(token).signal?.aborted) {
          const entry = { signal };
          entry.ready = Promise.resolve(read(token, fetch, { signal })).then(page => {
            entry.signal = null;
            entry.page = page;
            cached = null;
          }, error => {
            entry.error = error;
            if (pages.get(token) === entry) pages.delete(token);
          });
          pages.set(token, entry);
        }
        windows.push(pages.get(token));
      }
      for (const token of pages.keys()) {
        if (pages.size <= 6) break;
        if (!windows.includes(pages.get(token))) pages.delete(token);
      }
      // Only the requested section can block a seek. Later pages can
      // extend the lookahead on subsequent fills as they become ready.
      await windows[0].ready;
      if (signal?.aborted) return;
      if (windows[0].error) throw windows[0].error;
      let i = first;
      for (const { page } of windows) {
        if (!page) break;
        const duration = latest.offset + (i + 1) * historyParts * secondsPerPart * 1000;
        if (!matchesHistory(latest, page, duration) || page.stream.start !== i * historyParts) {
          if (!view) throw new Error('Invalid stream history');
          break;
        }
        view = view ? extendStream(view, page) : page;
        i++;
      }
      if (i * historyParts >= start) view = extendStream(view, latest);
      else view = { ...view, duration: latest.duration, stream: { ...view.stream, updated: latest.stream.updated } };
    } else {
      // Old publishers only linked each index to its predecessor.
      while (cursor.stream.start * secondsPerPart > seconds) {
        const prior = await read(cursor.stream.previous, fetch, { signal });
        if (signal?.aborted) return;
        if (!matchesHistory(latest, prior, cursor.duration - 3000)) throw new Error('Invalid stream history');
        legacy = extendStream(prior, legacy);
        cursor = prior;
      }
      view = extendStream(legacy, latest);
    }
    cached = { latest, first, view, signal };
    return view;
  };
}

// Start at a keyframe. At higher speeds keep more media ahead of the
// playhead, but bound speculative downloads even on very long recordings.
export function windowFor(r, seconds, rate = 1) {
  const { start, chunks } = r.stream;
  const last = start + chunks.length - 1;
  const current = Math.max(start, Math.min(last, Math.floor(seconds / secondsPerPart)));
  const ahead = rate === 0 ? 4 : Math.min(24, Math.max(10, Math.ceil(rate * 3)));
  return { first: current - current % group, last: Math.min(last, current + ahead) };
}

// Limit both concurrent requests and out-of-order responses awaiting append.
// A seek keeps overlapping work and immediately frees slots for the new group.
export function preloader(wake, read = mediaPart) {
  const entries = new Map();
  function request(token, entry) {
    const { signal } = entry.controller;
    read(token, fetch, { signal, reload: !!entry.failures }).then(bytes => {
      if (signal.aborted) return;
      entry.bytes = bytes;
      wake();
    }, () => {
      if (signal.aborted) return;
      entry.failures++;
      entry.timer = setTimeout(() => request(token, entry), Math.min(2500, 250 * 2 ** (entry.failures - 1)));
      wake();
    });
  }
  return (tokens, together = 1) => {
    const next = tokens.slice(0, 4);
    for (const [token, entry] of entries) {
      if (next.includes(token)) continue;
      clearTimeout(entry.timer);
      entry.controller.abort();
      entries.delete(token);
    }
    for (const token of next) {
      if (entries.has(token)) continue;
      const entry = { controller: new AbortController(), failures: 0 };
      entries.set(token, entry);
      request(token, entry);
    }
    if (together === 1) return entries.get(next[0]);
    const parts = next.slice(0, together).map(token => entries.get(token));
    if (parts.some(part => !part.bytes)) return { failures: parts.some(part => part.failures && !part.bytes) };
    const bytes = new Uint8Array(parts.reduce((size, part) => size + part.bytes.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      bytes.set(new Uint8Array(part.bytes), offset);
      offset += part.bytes.byteLength;
    }
    return { bytes };
  };
}

function update(buffer, operation) {
  return new Promise((resolve, reject) => {
    const done = () => {
      buffer.removeEventListener('error', fail);
      resolve();
    };
    const fail = () => reject(new Error('Invalid video segment'));
    buffer.addEventListener('updateend', done, { once: true });
    buffer.addEventListener('error', fail, { once: true });
    operation();
  });
}

// Read the browser's actual ranges. It may have independently evicted data.
function buffered(ranges, from, to) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= from + 0.01 && ranges.end(i) >= to - 0.01) return true;
  }
  return false;
}

// After filling an earlier gap, the decoder has lost the prediction chain
// for a partially buffered later group. Append from its keyframe in one
// operation, even if some of those frames are already in the time ranges.
export function appendPlan(r, ranges, first, last, lastAppended) {
  const { start, chunks } = r.stream;
  const length = (r.duration - r.offset) / 1000;
  const tokens = [];
  let part, together = 1;
  for (let n = first; n <= last && tokens.length < 4; n++) {
    if (buffered(ranges, n * secondsPerPart, Math.min(length, (n + 1) * secondsPerPart))) continue;
    if (part == null) {
      part = n;
      if (lastAppended !== n - 1) {
        together += n % group;
        tokens.push(...chunks.slice(n - start - n % group, n - start));
      }
    }
    tokens.push(chunks[n - start]);
  }
  return { tokens, together, part };
}

// Only intervene for a published part blocking playback. A slow prefetch,
// a pause or the live edge must not cause repeated downloads.
export function gapRecovery() {
  let blocked, since, repaired;
  return (video, part, now) => {
    if (part == null || video.paused || video.ended || video.error || video.readyState >= 3 ||
        part * secondsPerPart > video.currentTime + 0.25) {
      blocked = undefined;
      if (video.readyState >= 3) repaired = undefined;
      return;
    }
    const first = part - part % group;
    if (repaired === first) return;
    if (blocked !== part) {
      blocked = part;
      since = now;
    } else if (now - since >= 3000) {
      repaired = first;
      return first;
    }
  };
}

export function playStream(video, initial, display, playback) {
  let r = initial, timer, pollTimer, stopped, index, buffer, busy = false;
  let pending, lastAppended, shown = initial;
  const select = rewindHistory(initial);
  let lookup = new AbortController();
  function show(view, error) {
    const live = !error && !r.finished && broadcasting({ updated: r.stream.updated });
    const label = r.finished ? 'Unverified replay' : live ? 'Live · Unverified' : 'Stream paused · Waiting for updates';
    display(view, error ?? label, live);
  }
  show(r);
  const Source = window.MediaSource ?? window.ManagedMediaSource;
  if (!Source) {
    show(null, 'This browser needs Media Source support for streamed video.');
    return () => {};
  }
  const source = new Source();
  const url = URL.createObjectURL(source);
  const preload = preloader(wake);
  const recover = gapRecovery();

  // Catalog latency must never hold up appending already published video.
  async function poll() {
    try {
      if (document.hidden && video.paused) return;
      const item = (await publishedReplays()).find(row => row.id === r.id);
      if (stopped || !item || item.index === index || item.duration < r.duration || item.video !== r.video) return;
      const { replay } = await openPublished(item);
      if (stopped || replay.offset !== r.offset || replay.started !== r.started) return;
      const end = r.stream.start + r.stream.chunks.length;
      if (replay.stream.start > end) {
        pending = await recoverStream(r, pending ?? { cursor: replay, replay }, () => stopped);
        if (stopped || pending.cursor.stream.start > end) return;
      } else pending = null;
      r = extendStream(r, pending?.replay ?? replay);
      if (!pending) index = item.index;
      pending = null;
      wake();
    } catch { /* Continue buffered playback and retry discovery on the next poll. */ }
    finally { if (!stopped && !r.finished) pollTimer = setTimeout(poll, 2500); }
  }

  // Commit one segment per pass. Re-evaluate the playback position after
  // every asynchronous operation so a seek cannot queue behind a stale fill.
  async function fill() {
    const length = (r.duration - r.offset) / 1000;
    const target = playback.startAt ?? video.currentTime;
    const latest = r;
    const { signal } = lookup;
    let view;
    try { view = await select(latest, target, signal); }
    catch (error) {
      if (signal.aborted) return true;
      throw error;
    }
    if (stopped || !view || r !== latest) return true;
    if (view !== shown) {
      shown = view;
      show(view);
    }
    const { chunks } = view.stream;
    const rate = video.paused && playback.startAt == null ? 0 : video.playbackRate;
    const { first, last } = windowFor(view, target, rate);
    const { tokens, together, part } = appendPlan(view, buffer?.buffered ?? { length: 0 }, first, last, lastAppended);
    if (!buffer) tokens.unshift(r.video);
    const head = preload(tokens, buffer ? together : 1);
    show(null, head?.failures && !head.bytes ? 'Retrying video download…' : undefined);
    if (!buffer && head?.bytes) {
      const init = head.bytes;
      const bytes = new Uint8Array(init);
      const pos = bytes.findIndex((v, i) => v === 97 && bytes[i + 1] === 118 && bytes[i + 2] === 99 && bytes[i + 3] === 67);
      if (pos < 0) throw new Error();
      const codec = 'video/mp4; codecs="avc1.' + hex(init.slice(pos + 5, pos + 8)) + '"';
      buffer = source.addSourceBuffer(codec);
      await update(buffer, () => buffer.appendBuffer(init));
      return true;
    }
    if (!buffer) return false;
    if (source.duration !== length) source.duration = length;
    playback.startIfReady(buffer.buffered);
    const repair = recover(video, part, performance.now());
    if (repair != null) {
      // Discard only the incomplete group. Restart from its keyframe with
      // fresh requests, leaving the playhead and neighboring groups intact.
      preload([]);
      lastAppended = undefined;
      const from = repair * secondsPerPart;
      if (buffered(buffer.buffered, from, from + 0.1)) {
        await update(buffer, () => buffer.remove(from, Math.min(length, (repair + group) * secondsPerPart)));
      }
      return true;
    }
    if (head?.bytes) {
      await update(buffer, () => buffer.appendBuffer(head.bytes));
      // updateend alone also fires for discarded non-keyframes. Avoid
      // spinning on the same bytes and retry from a random access point.
      if (!buffered(buffer.buffered, part * secondsPerPart, Math.min(length, (part + 1) * secondsPerPart))) {
        lastAppended = undefined;
        throw new Error('Video segment was not buffered');
      }
      lastAppended = part;
      return true;
    }
    // Trim only complete groups outside the active window. Removing part of
    // a group can also discard dependent frames up to the next keyframe.
    const ranges = buffer.buffered;
    const before = (first - group) * secondsPerPart;
    const after = (Math.floor(last / group) + 2) * group * secondsPerPart;
    if (ranges.length && ranges.start(0) < before) {
      await update(buffer, () => buffer.remove(0, before));
      return true;
    }
    if (ranges.length && ranges.end(ranges.length - 1) > after) {
      await update(buffer, () => buffer.remove(after, length));
      return true;
    }
    if (!head && r.finished && last === chunks.length - 1 && source.readyState === 'open') source.endOfStream();
    return false;
  }
  function wake(event) {
    if (event?.type === 'seeking') {
      lookup.abort();
      lookup = new AbortController();
    }
    if (stopped || busy || video.error || source.readyState === 'closed') return;
    clearTimeout(timer);
    busy = true;
    fill().then(more => {
      busy = false;
      if (stopped) return;
      if (more) wake();
      else timer = setTimeout(wake, 500);
    }, () => {
      busy = false;
      if (stopped) return;
      show(null, 'Waiting for video · Retrying…');
      timer = setTimeout(wake, 1000);
    });
  }
  const events = ['play', 'seeking', 'ratechange', 'waiting', 'timeupdate'];
  for (const event of events) video.addEventListener(event, wake);
  source.addEventListener('sourceopen', wake, { once: true });
  if (!r.finished) pollTimer = setTimeout(poll, 2500);
  video.disableRemotePlayback = true;
  video.src = url;
  return () => {
    stopped = true;
    lookup.abort();
    clearTimeout(timer);
    clearTimeout(pollTimer);
    preload([]);
    for (const event of events) video.removeEventListener(event, wake);
    URL.revokeObjectURL(url);
  };
}
