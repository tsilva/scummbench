export const inputCapabilities = ['mouse', 'keyboard'];

export async function createHeadlessPool() {
  return { async start() {
    return {
      first: { tick: 1, width: 320, height: 200, png: Buffer.from([1]) },
      async act() { process.exit(23); },
      async finish() { return { elapsed: 0 }; },
      async close() {}
    };
  } };
}

export const inputProfile = () => ({ controls: [], menu: false });
export const planGestures = (_target, actions) => actions.map(action =>
  ({ type: 'gesture', ms: action.type === 'screenshot' ? 0 : action.ms ?? 100 }));
