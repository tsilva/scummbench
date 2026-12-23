export const inputCapabilities = ['mouse', 'keyboard'];

export async function createHeadlessPool() {
  return { async start(target, warmup, abort, evaluate) {
    if (!['sky', 'ft-demo'].includes(target) || warmup !== 3000) throw Error('Wrong edition');
    let tick = 0;
    const frame = () => ({ tick: ++tick, width: 320, height: 200, ...(evaluate && { evaluation: { private_event: tick } }), png: Buffer.from([tick]) });
    return { first: frame(), async menu() { throw Error('Private preview failed'); }, async act(actions) {
      if (actions.some(a => a.type !== 'gesture')) throw Error('Unexpected primitive');
      if (target === 'ft-demo' && actions[0].ms === 4999) throw Error('Private worker failure');
      return frame();
    }, async finish() { return { target, tick, elapsed: tick - 1, checks: Array.from({ length: tick }, (_, i) => [i+1, i]) }; },
    async close() {} };
  } };
}

export const inputProfile = target => ({ controls: [], menu: target === 'ft-demo', warmup: 3000 });
export const planGestures = (_target, actions) => actions.map(action =>
  ({ type: 'gesture', ms: action.type === 'screenshot' ? 0 : action.ms ?? 100 }));
