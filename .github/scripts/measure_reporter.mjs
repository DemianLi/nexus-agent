/**
 * 量測用的 vitest reporter：每條測試、每個檔的結果寫到 `NEXUS_MEASURE_RESULT`，由 `measure_e2e.py` 讀。
 * 邊跑邊寫，整遍被砍掉時留得住已經跑完的部分。
 */
import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';

/* global process, performance */

const text = (error) => String(error.stack ?? error.message ?? error);

export default class MeasureReporter {
  #out = process.env.NEXUS_MEASURE_RESULT;
  #root = '';
  #started = new Map();
  #result = { peak: 0, tests: [], files: {}, errors: [], finished: false };

  onInit(vitest) {
    this.#root = vitest.config.root;
  }

  onTestModuleQueued(module) {
    this.#started.set(module.moduleId, performance.now());
    this.#result.peak = Math.max(this.#result.peak, this.#started.size);
  }

  onTestCaseResult(test) {
    const { state, errors = [] } = test.result();
    this.#result.tests.push({
      file: this.#file(test.module),
      name: test.fullName,
      state,
      errors: errors.map(text),
    });
    this.#write();
  }

  onTestModuleEnd(module) {
    const started = this.#started.get(module.moduleId);
    this.#started.delete(module.moduleId);
    if (started !== undefined) {
      this.#result.files[this.#file(module)] = (performance.now() - started) / 1000;
    }
    this.#fail(module, module.errors());
    for (const suite of module.children.allSuites()) this.#fail(module, suite.errors());
    this.#write();
  }

  onTestRunEnd(_modules, errors) {
    this.#result.errors.push(...errors.map((error) => ({ where: '檔外', text: text(error) })));
    this.#result.finished = true;
    this.#write();
  }

  #file(module) {
    return relative(this.#root, module.moduleId);
  }

  #fail(module, errors) {
    for (const error of errors) {
      this.#result.errors.push({ where: `${this.#file(module)}（檔層）`, text: text(error) });
    }
  }

  #write() {
    if (this.#out) writeFileSync(this.#out, JSON.stringify(this.#result));
  }
}
