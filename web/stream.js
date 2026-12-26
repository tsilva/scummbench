import { broadcasting, mediaPart, openPublished, publishedReplays, hex } from './replay-model.js';

// Each fourth chunk starts with an IDR. Never start decoding an arbitrary
// three-second chunk after a seek or a missed catalog update.
export function windowFor(r, seconds) {
  const { start, chunks } = r.stream;
  const last = start + chunks.length - 1;
  const current = Math.max(start, Math.min(last, Math.floor(seconds / 3)));
  return { first: current - current % 4, last: Math.min(last, current + 4) };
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

export function playStream(video, initial, display) {
  let r = initial, timer, stopped, nextPoll = Date.now() + 2000, index, buffer, joined = false;
  const duration = () => (r.duration - r.offset) / 1000;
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
  const loaded = new Set();
  async function poll() {
    if (r.finished || Date.now() < nextPoll) return;
    nextPoll = Date.now() + 2500;
    const item = (await publishedReplays()).find(row => row.id === r.id);
    if (!item || item.index === index || item.duration < r.duration || item.video !== r.video) return;
    const { replay } = await openPublished(item);
    if (stopped || replay.offset !== r.offset || replay.started !== r.started) return;
    index = item.index;
    r = replay;
    display(r, label());
  }
  async function fill() {
    if (!buffer) {
      const init = await mediaPart(r.video);
      const bytes = new Uint8Array(init);
      const pos = bytes.findIndex((v, i) => v === 97 && bytes[i + 1] === 118 && bytes[i + 2] === 99 && bytes[i + 3] === 67);
      if (pos < 0 || stopped) throw new Error();
      const codec = 'video/mp4; codecs="avc1.' + hex(init.slice(pos + 5, pos + 8)) + '"';
      buffer = source.addSourceBuffer(codec);
      await update(buffer, () => buffer.appendBuffer(init));
    }
    const length = duration();
    if (source.duration !== length) source.duration = length;
    const jump = !joined || video.currentTime < r.stream.start * 3;
    const target = jump && !r.finished ? Math.max(0, length - 3) : video.currentTime;
    const { first, last } = windowFor(r, target);
    // Removing even one reference frame can evict dependent pictures up to
    // the next keyframe. Drop complete groups and invalidate them together.
    for (const n of loaded) {
      const group = n - n % 4;
      if (group >= first - 4 && group <= last + 4) continue;
      await update(buffer, () => buffer.remove(group * 3, group * 3 + 12));
      for (let i = group; i < group + 4; i++) loaded.delete(i);
    }
    for (let n = first; n <= last && !stopped; n++) {
      if (loaded.has(n)) continue;
      const part = await mediaPart(r.stream.chunks[n - r.stream.start]);
      await update(buffer, () => buffer.appendBuffer(part));
      loaded.add(n);
    }
    if (jump && !r.finished) {
      video.currentTime = target;
      if (!joined) video.play().catch(() => {});
    }
    joined = true;
    if (r.finished && last === r.stream.chunks.length - 1 && source.readyState === 'open') source.endOfStream();
  }
  async function tick() {
    if (stopped || video.error) return;
    let retry = false;
    try {
      if (joined && !document.hidden) await poll();
      await fill();
      display(null, label());
    } catch {
      retry = true;
      if (!stopped) display(null, 'Waiting for video · Retrying…');
    }
    if (!stopped) timer = setTimeout(tick, retry ? 2500 : 500);
  }
  source.addEventListener('sourceopen', tick, { once: true });
  video.disableRemotePlayback = true;
  video.src = url;
  return () => {
    stopped = true;
    clearTimeout(timer);
    URL.revokeObjectURL(url);
  };
}
