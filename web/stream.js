import { broadcasting, mediaPart, openPublished, publishedReplays, hex } from './replay-model.js';

const secondsPerPart = 3, group = 4;
export const liveDelay = 2 * secondsPerPart * 1000;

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
  return tokens => {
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
    return entries.get(next[0]);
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

export function playStream(video, initial, display) {
  let r = initial, timer, pollTimer, stopped, index, buffer, joined = false, busy = false;
  const label = () => r.finished ? 'Unverified replay' : broadcasting({ updated: r.stream.updated })
    ? 'Live · Unverified' : 'Stream paused · Waiting for updates';
  display(r, label());
  const Source = window.MediaSource ?? window.ManagedMediaSource;
  if (!Source) {
    display(null, 'This browser needs Media Source support for streamed video.');
    return () => {};
  }
  const source = new Source();
  const url = URL.createObjectURL(source);
  const preload = preloader(wake);

  // Catalog latency must never hold up appending already published video.
  async function poll() {
    try {
      if (document.hidden && video.paused) return;
      const item = (await publishedReplays()).find(row => row.id === r.id);
      if (stopped || !item || item.index === index || item.duration < r.duration || item.video !== r.video) return;
      const { replay } = await openPublished(item);
      if (stopped || replay.offset !== r.offset || replay.started !== r.started) return;
      index = item.index;
      r = replay;
      display(r, label());
      wake();
    } catch { /* Continue buffered playback and retry discovery on the next poll. */ }
    finally { if (!stopped && !r.finished) pollTimer = setTimeout(poll, 2500); }
  }

  // Commit one segment per pass. Re-evaluate the playback position after
  // every asynchronous operation so a seek cannot queue behind a stale fill.
  async function fill() {
    const length = (r.duration - r.offset) / 1000;
    const { start, chunks } = r.stream;
    const jump = !r.finished && (!joined || video.currentTime < start * secondsPerPart);
    const target = jump ? Math.max(0, length - liveDelay / 1000) : video.currentTime;
    const rate = video.paused && !jump ? 0 : video.playbackRate;
    const { first, last } = windowFor(r, target, rate);
    const missing = buffer ? [] : [r.video];
    for (let n = first; n <= last && missing.length < 4; n++) {
      if (!buffer || !buffered(buffer.buffered, n * secondsPerPart, Math.min(length, (n + 1) * secondsPerPart))) {
        missing.push(chunks[n - start]);
      }
    }
    const head = preload(missing);
    display(null, head?.failures && !head.bytes ? 'Waiting for video · Retrying…' : label());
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
    if (head?.bytes) {
      await update(buffer, () => buffer.appendBuffer(head.bytes));
      return true;
    }
    if (jump && buffered(buffer.buffered, target, length)) {
      video.currentTime = target;
      if (!joined) video.play().catch(() => {});
      joined = true;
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
  function wake() {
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
      display(null, 'Waiting for video · Retrying…');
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
    clearTimeout(timer);
    clearTimeout(pollTimer);
    preload([]);
    for (const event of events) video.removeEventListener(event, wake);
    URL.revokeObjectURL(url);
  };
}
