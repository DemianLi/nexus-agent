/**
 * 量同一個 plugin 的兩個版本並存（見 `plugin-coexist.ts`）。不進 CI 的只有人手直接跑；`plugin-coexist.test.ts` 在 tsx 子行程裡跑 `verify`。
 *
 * ```bash
 * # 並存、各被不同 thread 使用、舊版不再被呼叫（四種組合）
 * pnpm --filter @nexus/harness exec tsx src/measure/plugin-coexist-cli.ts verify
 * ```
 */

import { verifyCoexistence } from './plugin-coexist.js';

const command = process.argv[2];

if (command === 'verify') {
  for (const mode of ['dir', 'query'] as const) {
    for (const ext of ['ts', 'mjs'] as const) {
      const report = await verifyCoexistence({ mode, ext, ballastKb: 5, privateZod: false });
      console.log(JSON.stringify(report));
    }
  }
} else {
  console.error('用法：verify');
  process.exitCode = 2;
}
