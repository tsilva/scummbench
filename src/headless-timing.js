// Display offsets only. Mirror ScummWEB's headless-control.js schedule
// without dispatching input or including key values in the display feed.
export function headlessSchedule() {
  let buttons = 0, keys = new Set();
  return actions => {
    let ms = 0;
    const offsets = actions.map(action => {
      const start = ms;
      if (Number.isSafeInteger(action.duration) && action.duration >= 0 && action.duration <= 20000) {
        ms += action.duration;
        return start;
      }
      if (action.type === 'wait') ms += action.ms;
      if (action.type === 'move' || action.type === 'click') ms += 16;
      if (action.type === 'click' || action.type === 'key') {
        ms += (action.count ?? 1) * (Math.max(1, action.hold_ms ?? 80) + 50);
      }
      if (action.type === 'mouse') {
        if (action.buttons & ~buttons) ms += 80;
        else if (action.x != null || buttons !== action.buttons) ms += 16;
        buttons = action.buttons;
      }
      if (action.type === 'keyboard' && Array.isArray(action.keys)) {
        const next = new Set(action.keys);
        if (action.keys.some(k => !keys.has(k))) ms += 80;
        else if (next.size < keys.size) ms += 16;
        keys = next;
      }
      return start;
    });
    // Live previews compress virtual time. Replays use the recorded game
    // clock, which can run a little past the scheduled end at a tick boundary.
    return (duration, live = false) => {
      const scale = ms ? Math.min(live ? Infinity : 1, duration / ms) : 0;
      return offsets.map(offset => Math.round(offset * scale));
    };
  };
}
