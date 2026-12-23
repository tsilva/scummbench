// Only the local usage collector reads Codex records. Never send a rollout, thread ID,
// response ID, tool arguments, or paths to the gateway.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'total_tokens'];
const check = ok => { if (!ok) throw new Error('Unverified Codex usage'); };

async function threadFor(scope, env, directory) {
  if (env.CODEX_THREAD_ID) {
    check(uuid.test(env.CODEX_THREAD_ID));
    return env.CODEX_THREAD_ID;
  }
  if (!uuid.test(scope)) return;
  check((await lstat(path.dirname(directory))).isDirectory() && (await lstat(directory)).isDirectory());
  const file = path.join(directory, scope);
  const info = await lstat(file);
  check(info.isFile() && info.size < 100);
  const id = (await readFile(file, 'utf8')).trim();
  if (uuid.test(id)) return id;
}

// Codex uses dated rollout directories. Never guess from recency or cwd.
async function resolveRollout(home, id) {
  const root = path.join(home, 'sessions');
  const matches = [];
  for (const year of await readdir(root, { withFileTypes: true })) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    for (const month of await readdir(path.join(root, year.name), { withFileTypes: true })) {
      if (!month.isDirectory() || !/^\d{2}$/.test(month.name)) continue;
      const parent = path.join(root, year.name, month.name);
      for (const day of await readdir(parent, { withFileTypes: true })) {
        if (!day.isDirectory() || !/^\d{2}$/.test(day.name)) continue;
        const dir = path.join(parent, day.name);
        for (const file of await readdir(dir, { withFileTypes: true })) {
          if (file.isFile() && file.name.startsWith('rollout-') && file.name.endsWith('-' + id + '.jsonl'))
            matches.push(path.join(dir, file.name));
        }
      }
    }
  }
  check(matches.length === 1);
  return matches[0];
}

function counts(value) {
  check(fields.every(k => Number.isSafeInteger(value[k]) && value[k] >= 0));
  check(value.input_tokens + value.output_tokens === value.total_tokens
    && value.cached_input_tokens <= value.input_tokens && !value.cache_write_input_tokens);
  return fields.map(k => value[k]);
}

// Keep only counters and identities between reads. Never reparse the entire
// conversation on every click, or consume an unfinished trailing record.
export class UsageCursor {
  offset = 0;
  prefix = createHash('sha256');
  seen = new Map();
  turns = new Map();
  totals = fields.map(() => 0);
  legacyTotal = 0;
  constructor(file, id) { this.file = file; this.id = id; }

  accept({ type, payload: p }, calls) {
    if (type === 'session_meta') {
      check(!this.header && p.id === this.id && !p.forked_from_id && p.model_provider === 'openai');
      this.header = true;
    } else if (type === 'turn_context') {
      this.turns.set(p.turn_id, { model: p.model, tier: p.service_tier });
    } else if (type === 'event_msg' && p.type === 'token_count' && p.info?.total_token_usage) {
      this.legacyTotal = Math.max(this.legacyTotal, p.info.total_token_usage.total_tokens);
    } else if (type === 'token_usage_record') {
      check(this.header && p.thread_id === this.id && typeof p.response_id === 'string' && p.response_id);
      const { model, tier } = this.turns.get(p.turn_id);
      check(typeof model === 'string' && (!p.model || p.model === model));
      const delta = counts(p.usage);
      const signature = JSON.stringify([p.turn_id, model, tier, ...delta]);
      if (this.seen.has(p.response_id)) return check(this.seen.get(p.response_id) === signature);
      const totals = counts(p.thread_token_usage);
      check(delta.every((n, i) => this.totals[i] + n === totals[i]));
      this.totals = totals;
      this.seen.set(p.response_id, signature);
      const [input_tokens, cached_input_tokens, output_tokens] = delta;
      const service_tier = tier == null || tier === 'default' || tier === 'standard' ? 'standard'
        : tier === 'priority' ? 'priority' : 'unknown';
      calls.push({ model, input_tokens, cached_input_tokens, output_tokens, service_tier });
    }
  }

  async read(boundary = false, through) {
    const file = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const calls = [];
    try {
      const { dev, ino, size: length } = await file.stat();
      const size = through ?? length;
      check(Number.isSafeInteger(size) && size >= 0 && size <= length);
      const key = dev + ':' + ino;
      this.key ??= key;
      check(this.key === key && size >= this.offset);
      if (size > this.offset) {
        const stream = file.createReadStream({ start: this.offset, end: size - 1, autoClose: false, encoding: 'utf8' });
        let tail = '';
        for await (const chunk of stream) {
          const lines = (tail + chunk).split('\n');
          tail = lines.pop();
          for (const line of lines) {
            this.prefix.update(line + '\n');
            this.offset += Buffer.byteLength(line) + 1;
            this.accept(JSON.parse(line), calls);
          }
        }
      }
      check(this.header && (!boundary || (this.offset === size && this.legacyTotal <= this.totals[3])));
      return calls;
    } finally { await file.close(); }
  }
}

export function usageReporter({ env = process.env, directory, settle = 150 } = {}) {
  let cursor, sequence = 0;
  const home = env.CODEX_HOME || path.join(homedir(), '.codex');
  const report = async request => {
    if (request?.method !== 'tools/call' || request.id === undefined || !request.params) return;
    const { name, arguments: args } = request.params;
    if (request.params._meta) delete request.params._meta['scummbench.dev/usage'];
    if (name === 'mcp_runtime' || name === 'benchmark_usage') return;
    const start = name === 'session' && args?.operation === 'start';
    const close = name === 'session' && args?.operation === 'close';
    if (!start && !cursor) return;
    let calls = null;
    try {
      // Usage is appended by the host just after issuing a tool request.
      if (name === 'act' || name === 'session') await delay(close ? 3 * settle : settle);
      if (start) {
        const id = await threadFor(args.run_id, env, directory);
        check(id && (!cursor || id === cursor.id));
        if (!cursor) {
          cursor = new UsageCursor(await resolveRollout(home, id), id);
          await cursor.read(true); // Exclude the entire pre-game prefix.
          calls = [];
        }
      }
      calls ??= await cursor.read(start || close);
    } catch {
      cursor = undefined;
    }
    request.params._meta = { ...request.params._meta,
      'scummbench.dev/usage': { provider: 'openai', sequence: ++sequence, calls } };
    if (close) cursor = undefined;
  };
  report.checkpoint = () => cursor && ({ offset: cursor.offset, digest: cursor.prefix.copy().digest('hex') });
  report.restore = async (scope, saved) => {
    cursor = undefined;
    sequence = saved.sequence ?? 0;
    if (!saved.cursor) return;
    try {
      const id = await threadFor(scope, env, directory);
      check(uuid.test(id));
      const previous = new UsageCursor(await resolveRollout(home, id), id);
      await previous.read(false, saved.cursor.offset);
      check(previous.offset === saved.cursor.offset && previous.prefix.copy().digest('hex') === saved.cursor.digest);
      cursor = previous;
    } catch { /* Missing coverage must remain unpriced. */ }
  };
  return report;
}
