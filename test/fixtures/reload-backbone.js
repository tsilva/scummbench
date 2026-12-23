export const inputCapabilities = ['mouse', 'keyboard'];

export async function createHeadlessPool() {
  return { async start(target) {
    // The first input kills the gateway, so only the opening tick is proven.
    const native = { identity: target, commands: [], digest: '1' };
    return {
      first: { tick: 1, width: 320, height: 200, png: Buffer.from([1]), native },
      async act() { process.exit(23); },
      async finish() { return { target, tick: 1, input: { identity: target }, commands: [], elapsed: 0, checks: [[1, 0]] }; },
      async close() {}
    };
  } };
}

export const inputProfile = () => ({ controls: [], menu: false });
export const planGestures = (_target, actions) => actions.map(action =>
  ({ type: 'gesture', ms: action.type === 'screenshot' ? 0 : action.ms ?? 100 }));
