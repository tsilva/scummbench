export const inputCapabilities = ['mouse', 'keyboard'];

export async function createHeadlessPool() {
  return { async start(target, warmup, abort, evaluate, startup, options) {
    if (!['sky', 'ft-demo', 'queen'].includes(target) || warmup !== 3000) throw Error('Wrong edition');
    const history = options?.history && target === 'queen';
    let tick = 0, ms = 0;
    const checks = [];
    const condition = evaluate && JSON.parse(evaluate.condition);
    const frame = (duration = warmup) => {
      if (tick) ms += duration;
      checks.push([++tick, ms]);
      const stop = condition?.synthetic === tick ? { elapsed_ms: 10, interrupted: duration > 10 } : null;
      return { tick, ...(history && { history: { earliest_ms: Math.max(0, ms - 60000), now_ms: ms, fps: 8 } }),
        width: 320, height: 200, native: { identity: target, commands: [], digest: String(tick) }, ...(evaluate && { evaluation: { private_event: tick }, stop }), png: Buffer.from([tick]) };
    };
    return { first: frame(),
      async readFrames(times) {
        if (!history || times.length > 8) throw Error('Invalid frame request');
        return times.map(at => ({ ms: at, png: Buffer.from(String(at)) }));
      },
      async menu() { throw Error('Private preview failed'); }, async act(actions) {
      if (actions.some(a => a.type !== 'gesture')) throw Error('Unexpected primitive');
      if (target === 'ft-demo' && actions[0].ms === 4998) process.exit(12); // Synthetic gateway crash.
      if (target === 'ft-demo' && actions[0].ms === 4999) throw Error('Private worker failure');
      return frame(actions[0].ms);
    }, async finish() {
      if (history) return { target, tick, input: { identity: target }, commands: [], elapsed: ms, checks };
      const step = evaluate ? 10 : 1;
      return { target, tick, input: { identity: target }, commands: [], elapsed: (tick - 1) * step, checks: Array.from({ length: tick }, (_, i) => [i+1, i * step]) };
    },
    async close() {} };
  } };
}

export const inputProfile = target => ({ controls: [], menu: target === 'ft-demo', warmup: 3000 });
export const planGestures = (_target, actions) => actions.map((action, index) => {
  if (action.keys?.includes('@missing')) throw Error('Invalid action at index ' + index + ': unknown control');
  return { type: 'gesture', ms: action.type === 'screenshot' ? 0 : action.ms ?? 100 };
});
