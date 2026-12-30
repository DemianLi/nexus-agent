#!/usr/bin/env node
/**
 * 補標（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）的命令列：把一段時間內還沒貼標籤、或該重貼的題目交給跑著的 serve 補。只走命令列，同 `account-cli.ts`。
 * 為什麼交給 serve、怎麼交，見 `turn-labels/label-backfill-spool.ts`。
 *
 * @module
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { resolveHarnessHome } from './harness-home.js';
import { HARNESS_VERSION } from './harness-version.js';
import {
  BACKFILL_ALIVE_FILE,
  BACKFILL_POLL_MS,
  LABEL_BACKFILL_DIR,
} from './turn-labels/label-backfill-spool.js';
import type { BackfillReport } from './turn-labels/label-backfill-spool.js';

export const LABEL_BACKFILL_CLI_USAGE = `用法：label-backfill --from <時間> --to <時間> [選項]

把 [from, to) 之間開始、還沒貼標籤的題目交給跑著的 serve 補標。模型貼成 other、之後清單新增或恢復過主題的也重送一次；
其他有標籤或人工更正的不重送，重跑是安全的。

選項：
  --from <時間>             含。ISO 8601 日期（2026-12-01，當天 00:00 UTC）或時刻（2026-12-01T08:00:00+08:00）
  --to <時間>               不含。格式同上
  --dry-run                 只數要送幾個分類請求、幾條 thread，不送
  --timeout-ms <毫秒>       等 serve 做完的上限，預設 3600000（一小時）
  --help                    印這段話
  --version                 印這個 harness 的版本就退出

要先有一個跑著的 serve：同一個 $NEXUS_AGENT_HOME（沒設就是 ~/.nexus-agent）、帶 --live、turn-label-llm 那一列開著。
誰擁有那個 home，誰就能交。`;

export interface LabelBackfillCliOptions {
  readonly argv: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly printer?: {
    readonly log: (line: string) => void;
    readonly error: (line: string) => void;
  };
  readonly pollMs?: number;
}

class UsageError extends Error {}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;

/** 讀一個時間：只有日期當 UTC 那天的 00:00。 */
export function parseInstant(text: string, flag: string): number {
  const value = Date.parse(DATE_ONLY.test(text) ? `${text}T00:00:00Z` : text);
  if (Number.isNaN(value) || !/^\d{4}-\d{2}-\d{2}/u.test(text)) {
    throw new UsageError(`${flag} 不是 ISO 8601 的日期或時刻：${text}`);
  }
  return value;
}

function parse(
  argv: readonly string[],
): 'help' | 'version' | { from: number; to: number; dryRun: boolean; timeoutMs: number } {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        from: { type: 'string' },
        to: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'timeout-ms': { type: 'string' },
        help: { type: 'boolean' },
        version: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (values.help === true) return 'help';
  if (values.version === true) return 'version';
  if (values.from === undefined || values.to === undefined) {
    throw new UsageError('要給 --from 與 --to。');
  }
  const from = parseInstant(values.from, '--from');
  const to = parseInstant(values.to, '--to');
  if (from >= to) throw new UsageError('--from 要早於 --to。');
  const timeoutMs = values['timeout-ms'] === undefined ? 3_600_000 : Number(values['timeout-ms']);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new UsageError('--timeout-ms 要是正整數。');
  }
  return { from, to, dryRun: values['dry-run'] === true, timeoutMs };
}

/** 有沒有一個開了每輪標籤的 serve 在收件：它寫的 pid 還活著，而且最近寫過。 */
async function serveAlive(dir: string, pollMs: number): Promise<boolean> {
  const file = join(dir, BACKFILL_ALIVE_FILE);
  try {
    const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
    if (Date.now() - info.mtimeMs > pollMs * 5) return false;
    process.kill(Number.parseInt(text, 10), 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns 退出碼：0 做完（有分類失敗也算做完，數字照印）、1 serve 不在（開頭或等的途中）、回報做不了或等不到、2 用法錯。
 */
export async function runLabelBackfillCli(options: LabelBackfillCliOptions): Promise<number> {
  const printer = options.printer ?? {
    log: (line: string) => console.log(line),
    error: (line: string) => console.error(line),
  };
  let parsed;
  try {
    parsed = parse(options.argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    printer.error(error.message);
    return 2;
  }
  if (parsed === 'help') {
    printer.log(LABEL_BACKFILL_CLI_USAGE);
    return 0;
  }
  if (parsed === 'version') {
    printer.log(HARNESS_VERSION);
    return 0;
  }
  const pollMs = options.pollMs ?? BACKFILL_POLL_MS;
  const dir = join(resolveHarnessHome(options.env ?? process.env), LABEL_BACKFILL_DIR);
  if (!(await serveAlive(dir, pollMs))) {
    printer.error(
      '沒有一個開了每輪標籤的 serve 在收件：先用同一個 home 起 serve（帶 --live、turn-label-llm 那一列開著），再補。',
    );
    return 1;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const id = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID()}`;
  const staged = join(dir, `.${id}.tmp`);
  await writeFile(
    staged,
    JSON.stringify({ from: parsed.from, to: parsed.to, dryRun: parsed.dryRun }),
    { mode: 0o600, flag: 'wx' },
  );
  await rename(staged, join(dir, `${id}.request.json`));
  const resultFile = join(dir, `${id}.result.json`);
  const deadline = Date.now() + parsed.timeoutMs;
  for (;;) {
    const text = await readFile(resultFile, 'utf8').catch(() => undefined);
    if (text !== undefined) {
      await unlink(resultFile).catch(() => undefined);
      const report = JSON.parse(text) as BackfillReport | { readonly error: string };
      if ('error' in report) {
        printer.error(`serve 做不了這份補標：${report.error}`);
        return 1;
      }
      printer.log(
        parsed.dryRun
          ? `試算：${String(report.threads)} 條 thread、${String(report.requests)} 個分類請求要送（沒有送）。`
          : `補標：${String(report.threads)} 條 thread、${String(report.requests)} 題；貼上 ${String(report.labeled)}、跳過 ${String(report.skipped)}、失敗 ${String(report.failed)}。`,
      );
      for (const line of report.errors) printer.error(`沒補到：${line}`);
      return 0;
    }
    if (!(await serveAlive(dir, pollMs))) {
      // 請求不收回：同一個 home 的 serve 再起來會撿（做到一半的也會放回去重做）。
      printer.error(
        `serve 不在收件了（心跳停了）；這份補標留在交件匣，同一個 home 的 serve 再起來會接著做，結果留在 ${resultFile}。`,
      );
      return 1;
    }
    if (Date.now() > deadline) {
      // 還沒被撿走的收回來，免得 serve 晚一點又做。撿走了的照做（serve 中途停了，再起來也會接著做），結果留在交件匣。
      await unlink(join(dir, `${id}.request.json`)).catch(() => undefined);
      printer.error(
        `等了 ${String(parsed.timeoutMs)} 毫秒還沒做完；serve 撿走了的會照做，結果留在 ${resultFile}。`,
      );
      return 1;
    }
    await sleep(Math.min(500, pollMs));
  }
}

if (import.meta.main) {
  process.exitCode = await runLabelBackfillCli({ argv: process.argv.slice(2) });
}
