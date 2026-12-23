import { digest } from './contracts.js';

const reject = error => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error }) }] });

// RPC IDs are scoped to a transport. Hold only the last response (which may
// include images), but never redeliver a previous ID after its result expires.
// A reconnect has a new ID space and must use session recover.
export function actionReplies() {
  const seen = new Set();
  let last;
  return {
    discard() { last = undefined; },
    async execute(id, args, submit) {
      const hash = digest(JSON.stringify(args));
      if (last && last.id === id) return last.hash === hash ? last.pending : reject('Conflicting action request ID');
      if (seen.has(id)) return reject('Expired action request ID. Check status before new input.');
      if (seen.size >= 100000 || !(Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 256)))
        return reject('Invalid request ID or transport limit reached');
      seen.add(id);
      const pending = Promise.resolve().then(submit);
      last = { id, hash, pending };
      return pending;
    }
  };
}
