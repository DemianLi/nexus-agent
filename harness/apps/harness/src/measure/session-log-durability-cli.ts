/**
 * 量「`append` 到落盤確認」的延遲（見 `session-log-durability.ts`）。不進 CI。
 *
 * ```bash
 * pnpm --filter @nexus/harness exec tsx --tsconfig ../../../tsconfig.runtime.json src/measure/session-log-durability-cli.ts --dir <寫在哪一顆碟上的空目錄>
 * ```
 *
 * `--dir` 要給：`fsync` 的代價跟著檔案系統走，前後對照要指到同一顆碟。每一次執行在底下開自己的 run 目錄，不清。
 *
 * @module
 */

import { loadavg } from 'node:os';
import { parseArgs } from 'node:util';

import { createJsonlSessionStore } from '../jsonl-session-store.js';
import { measureDurability } from './session-log-durability.js';

const { values } = parseArgs({
  options: {
    dir: { type: 'string' },
    runs: { type: 'string', default: '3' },
    steps: { type: 'string', default: '50' },
    burst: { type: 'string', default: '8' },
    bytes: { type: 'string', default: '1024' },
    gap: { type: 'string', default: '2' },
    idle: { type: 'string', default: '30' },
  },
});

const integer = (name: string, raw: string): number => {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`--${name} 要非負整數：${raw}`);
  return value;
};

if (values.dir === undefined) throw new Error('--dir 要給一個目錄');

const workload = {
  steps: integer('steps', values.steps!),
  eventsPerBurst: integer('burst', values.burst!),
  payloadBytes: integer('bytes', values.bytes!),
  gapMs: integer('gap', values.gap!),
  idleMs: integer('idle', values.idle!),
};
const ms = (value: number): string => `${value.toFixed(2)}ms`;
console.log(`負載 ${JSON.stringify(workload)}`);
for (let run = 1; run <= integer('runs', values.runs!); run += 1) {
  const store = createJsonlSessionStore({ rootDir: values.dir });
  const result = await measureDurability({ store, sessionId: 'measure', workload });
  const { appendToDurableMs: a, barrierWaitMs: b } = result;
  console.log(
    `run ${run}：${result.appended} 顆、${result.batches} 批、未確認 ${result.unconfirmed}；` +
      `append→落盤 p50=${ms(a.p50)} p99=${ms(a.p99)} max=${ms(a.max)}；` +
      `屏障 n=${b.n} p50=${ms(b.p50)} p99=${ms(b.p99)} max=${ms(b.max)}；` +
      `負載平均 ${loadavg()[0]!.toFixed(2)}`,
  );
}
