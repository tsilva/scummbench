import { through } from './replay-model.js';

// Only the focused viewer keeps history. Hold compressed frames, sharing
// identical consecutive images while the game waits for the next turn.
function sameImage(a, b) {
  if (a?.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class LiveTimeline {
  constructor({ maxBytes = 48 * 1024 * 1024, maxFrames = 4800 } = {}) {
    this.maxBytes = maxBytes;
    this.maxFrames = maxFrames;
    this.frames = [];
    this.bytes = 0;
    this.mode = 'live';
    this.at = 0;
  }

  get start() { return this.frames[0]?.at ?? 0; }
  get end() { return this.frames.at(-1)?.at ?? 0; }
  get current() { return this.frames[through(this.frames, this.at) - 1]; }

  append(at, image, data, rows) {
    const last = this.frames.at(-1);
    if (sameImage(last?.image, image)) image = last.image;
    else this.bytes += image.byteLength;
    // Both feeds replace their snapshots, so an old frame keeps its own
    // metrics and receipt states even after newer polls succeed.
    this.frames.push({ at: Math.max(this.end, at), image, data, rows });
    while (this.frames.length > 1 && (this.bytes > this.maxBytes || this.frames.length > this.maxFrames)) {
      const first = this.frames.shift();
      if (first.image !== this.frames[0].image) this.bytes -= first.image.byteLength;
    }
    this.at = this.mode === 'live' ? this.end : Math.max(this.at, this.start);
  }

  seek(at) {
    this.at = Math.max(this.start, Math.min(this.end, at));
    this.mode = this.at === this.end ? 'live' : 'paused';
  }

  seekAction(at) {
    if (this.mode !== 'paused' || !Number.isFinite(at) || at < this.start || at > this.end) return;
    // Selecting the newest action must not resume a paused stream.
    this.at = at;
  }

  toggle() {
    this.mode = this.mode === 'paused' ? 'playing' : 'paused';
  }

  advance(ms) {
    if (this.mode !== 'playing') return;
    if (this.at + ms >= this.end) this.seek(this.end);
    else this.at += ms;
  }
}
