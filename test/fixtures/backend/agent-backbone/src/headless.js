export const inputCapabilities = ['mouse', 'keyboard'];

export async function createHeadlessPool() {
  return { async start(target, warmup, abort, evaluate) {
    if (!['sky', 'ft-demo'].includes(target) || warmup !== 3000) throw Error('Wrong edition');
    let tick = 0;
    const condition = evaluate && JSON.parse(evaluate.condition);
    const frame = (duration = warmup) => {
      tick++;
      const stop = condition?.synthetic === tick ? { elapsed_ms: 10, interrupted: duration > 10 } : null;
      return { tick, width: 320, height: 200, native: { identity: target, commands: [], digest: String(tick) }, ...(evaluate && { evaluation: { private_event: tick }, stop }), png: Buffer.from([tick]) };
    };
    return { first: frame(), async menu() { throw Error('Private preview failed'); }, async act(actions) {
      if (actions.some(a => a.type !== 'gesture')) throw Error('Unexpected primitive');
      if (target === 'ft-demo' && actions[0].ms === 4998) process.exit(12); // Synthetic gateway crash.
      if (target === 'ft-demo' && actions[0].ms === 4999) throw Error('Private worker failure');
      return frame(actions[0].ms);
    }, async finish() {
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
