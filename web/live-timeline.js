import { through } from './replay-model.js';

// Estimate the next decision from recent submission gaps, weighting the
// newest gap most. A long interruption shouldn't stretch subsequent turns.
function turnDuration(rows) {
  const turns = [...Map.groupBy(rows, row => row.turn).values()].slice(-6);
  let cadence;
  for (let i = 1; i < turns.length; i++) {
    const gap = Math.min(10000, Math.max(0, turns[i][0].at - turns[i - 1][0].at));
    cadence = cadence == null ? gap : (cadence + gap) / 2;
  }
  return Math.min(1500 * turns.at(-1).length, Math.max(250, (cadence ?? 3000) * 0.8));
}

// Pace only the live overlay. Keep one schedule per turn across receipt
// updates. A new submission immediately replaces any remaining steps.
export class LiveActionPacer {
  observe(rows, now) {
    const latest = rows.at(-1);
    if (latest?.turn !== this.turn) {
      this.turn = latest?.turn;
      this.start = now;
      this.count = rows.filter(row => row.turn === this.turn).length;
      this.duration = latest && (this.initialized || latest.state === 'submitted') ? turnDuration(rows) : 0;
    }
    this.initialized = true;
  }

  limit(at) {
    if (!this.duration || at >= this.start + this.duration) return Infinity;
    return Math.max(0, Math.floor((at - this.start) * this.count / this.duration));
  }
}

export function waitingForAgent({ live, connected, ready, rows, actions, selection }) {
  return live && connected && ready && !selection?.length &&
    actions <= (rows.at(-1)?.n ?? 0) && !rows.some(row => row.state === 'submitted');
}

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
