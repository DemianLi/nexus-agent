/**
 * #3014 (b) 的離線核：25 題各走一次真的組裝（腳本模型，不打端點），記第一次請求送了哪些工具、幾位元組，
 * 對判分器期望的呼叫算漏給。直接跑這支印表：`pnpm exec tsx src/eval/l1/context-tools-check.ts`。
 *
 * @module
 */

import { pathToFileURL } from 'node:url';

import { shippedServePlugins } from '../../fixtures.js';
import { ScriptedChatModel } from '../../scripted-model.js';
import { runBenchmarkCase } from '../runner.js';
import type { ModelCallRecord } from '../runner.js';
import { L1_CASES } from './cases.js';
import { CompositionProbe } from './composition.js';
import { createContextToolsEntry } from './context-tools.js';

export interface ContextToolsRow {
  readonly caseId: string;
  readonly offered: readonly string[];
  readonly toolBytes: number;
  /** 判分器期望要叫、第一次請求卻沒送的工具。 */
  readonly missing: readonly string[];
  readonly expectsCalls: boolean;
}

export async function checkContextTools(): Promise<readonly ContextToolsRow[]> {
  const rows: ContextToolsRow[] = [];
  for (const testCase of L1_CASES) {
    const calls: ModelCallRecord[] = [];
    const model = new ScriptedChatModel({ turns: [{ content: '好。' }] });
    const bound = model as unknown as { boundTools?: readonly unknown[] };
    const probe = new CompositionProbe(() => bound.boundTools ?? []);
    await runBenchmarkCase(
      { id: testCase.id, prompt: testCase.prompt, expected: { toolCalls: [] } },
      {
        model,
        plugins: [...(await shippedServePlugins()), createContextToolsEntry()],
        calls,
        callbacks: [probe],
        ...(testCase.seedFiles === undefined ? {} : { seedFiles: testCase.seedFiles }),
      },
    );
    const offered = calls[0]!.tools.map((tool) => tool.name);
    const wanted = (testCase.expect.calls ?? []).map((call) => call.name);
    rows.push({
      caseId: testCase.id,
      offered,
      toolBytes: probe.first!.toolsArrayBytes,
      missing: [...new Set(wanted.filter((name) => !offered.includes(name)))],
      expectsCalls: wanted.length > 0,
    });
  }
  return rows;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const rows = await checkContextTools();
  console.log('| 題 | 送幾支 | schema B | 漏給 |\n|---|---:|---:|---|');
  for (const row of rows) {
    console.log(
      `| ${row.caseId} | ${row.offered.length} | ${row.toolBytes} | ${row.missing.join('、') || '—'} |`,
    );
  }
  const using = rows.filter((row) => row.expectsCalls);
  const missed = using.filter((row) => row.missing.length > 0);
  const average = (pick: (row: ContextToolsRow) => number) =>
    (rows.reduce((sum, row) => sum + pick(row), 0) / rows.length).toFixed(1);
  console.log(
    `漏給率 ${missed.length}／${using.length}｜第一次請求平均 ${average((r) => r.offered.length)} 支、${average((r) => r.toolBytes)} B`,
  );
}
