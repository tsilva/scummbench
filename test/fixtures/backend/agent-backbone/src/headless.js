export const inputCapabilities = ['mouse', 'keyboard'];

export async function createHeadlessPool() {
  return { async start(target, warmup, abort, evaluate) {
    if (target !== 'sky' || warmup !== 3000) throw Error('Wrong edition');
    let tick = 0;
    const frame = () => ({ tick: ++tick, width: 320, height: 200, ...(evaluate && { evaluation: { private_event: tick } }), png: Buffer.from([tick]) });
    return { first: frame(), async act(actions) {
      if (actions.some(a => !['mouse', 'keyboard', 'wait'].includes(a.type))) throw Error('Unexpected primitive');
      return frame();
    }, async finish() { return { target, tick, elapsed: tick - 1, checks: Array.from({ length: tick }, (_, i) => [i+1, i]) }; },
    async close() {} };
  } };
}
