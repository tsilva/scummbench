import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';

export class RunEvaluation extends EventEmitter {
  constructor({ condition }) {
    super();
    this.condition = JSON.parse(condition);
  }
  async accept(sample) {
    if (sample.private_event === this.condition.synthetic) this.result = { success: true, condition: this.condition };
  }
  fail() { this.result = { success: false }; }
}

export function evaluationReporter(logPath, resultPath) {
  return {
    async finish(result) { await writeFile(resultPath, JSON.stringify(result), { flag: 'wx' }); },
    async close() {}
  };
}
