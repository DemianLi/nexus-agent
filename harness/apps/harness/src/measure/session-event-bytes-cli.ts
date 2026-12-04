/**
 * 量既有會話日誌裡單顆事件的位元組分佈（見 `session-event-bytes.ts`）。唯讀，不進 CI。
 *
 * ```bash
 * pnpm --filter @nexus/harness exec tsx --tsconfig ../../../tsconfig.runtime.json src/measure/session-event-bytes-cli.ts <目錄...>
 * ```
 *
 * 目錄的認法同 `eval:sessions`。讀不了的日誌只報份數。
 *
 * @module
 */

import { readSessionLogs } from '../eval/session-scan.js';
import { BYTE_THRESHOLDS, summarizeEventBytes } from './session-event-bytes.js';
import type { ByteStats } from './session-event-bytes.js';

const roots = process.argv.slice(2);
if (roots.length === 0) throw new Error('要給至少一個目錄');

const { logs, unreadable } = await readSessionLogs(roots);
const { all, byType } = summarizeEventBytes(logs.flatMap((log) => log.events));
const row = (name: string, s: ByteStats): string =>
  `| ${name} | ${s.n} | ${s.p50} | ${s.p99} | ${s.max} | ${s.over.join(' | ')} |`;

console.log(`日誌 ${logs.length} 份，讀不了 ${unreadable.length} 份。位元組含換行。`);
console.log(
  `| 種類 | 顆數 | p50 | p99 | 最大 | ${BYTE_THRESHOLDS.map((limit) => `>${limit / 1024}KiB`).join(' | ')} |`,
);
console.log(`|${' --- |'.repeat(5 + BYTE_THRESHOLDS.length)}`);
console.log(row('全部', all));
for (const [type, stats] of byType) console.log(row(`\`${type}\``, stats));
