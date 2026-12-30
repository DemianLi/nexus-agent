/**
 * 補標的**交件匣**（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）：命令列（`label-backfill-cli.ts`）把一份請求放進 home 底下的
 * `label-backfill/`，跑著的 serve（前台）撿起來做、把結果放回同一個目錄。
 *
 * **為什麼交給跑著的 serve，不在命令列裡自己送**：會話日誌一條 thread 只有一個寫者（寫租約在 serve 的行程手上），命令列直接追加會跟它搶；
 * 分類用的模型與憑證也都是 serve 那一份。所以命令列只負責交件與等結果，讀日誌、送分類、寫標籤都在 serve 裡，跟線上貼標走同一條路。
 *
 * **信任模型同 `account-cli`**：誰擁有那個 home、誰就能交件（目錄 `0700`、檔 `0600`）。交件匣不收帳號身分，稽核記 `turn_label_backfill`（沒有 `by`）。
 *
 * ## 檔案
 *
 * - `<id>.request.json`：命令列放的 `{ from, to, dryRun }`（epoch 毫秒，`[from, to)`）。
 * - `<id>.running.json`：serve 撿起來時把請求改名成這個，撿過的不再撿。serve 起來時先把上一台留下的（做到一半被殺）改回
 *   `.request.json` 重做：拿得到 home 鎖的平台上同一個 home 只起得了一個 serve，留下的一定沒人在做（拿不到鎖的平台本來就不擋第二個 serve，
 *   兩台共用一個 home 時同一份可能做兩次）；已經貼上的不重送，重做是安全的。
 *   停止收件時手上那一題的分類中止、不再送下一題，請求也改回 `.request.json`，留給下一次起來的 serve。
 * - `<id>.result.json`：做完的結果（原子寫入），見 {@link BackfillReport}。命令列讀完自己刪。
 * - `serve.alive`：serve 每一輪掃描時寫一次，第一行是自己的 pid，第二行是統計的時區（{@link aliveText}）。命令列看它判斷有沒有一個
 *   開了每輪標籤的 serve 在收件，只寫日期的範圍也照那個時區換算，不自己讀設定。
 *
 * @module
 */

import { mkdir, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { SessionStore } from '@nexus/core';

import type { AccountAudit } from '../accounts/account-audit.js';
import { writeAtomic } from '../atomic-file.js';
import { readTurnTopics } from './topic-list.js';
import { unlabeledTurnsInRange } from './turn-label-llm.js';
import type { TurnLabelWriter } from './turn-label-writer.js';

/** home 底下的交件匣。 */
export const LABEL_BACKFILL_DIR = 'label-backfill';
/** serve 在收件的記號。 */
export const BACKFILL_ALIVE_FILE = 'serve.alive';
/** serve 多久掃一次交件匣。 */
export const BACKFILL_POLL_MS = 2000;

/** {@link BACKFILL_ALIVE_FILE} 的內容。 */
export function aliveText(pid: number, timeZone: string): string {
  return `${String(pid)}\n${timeZone}\n`;
}

/** 讀回 {@link aliveText}；沒寫完的回 `undefined`。 */
export function parseAlive(
  text: string,
): { readonly pid: number; readonly timeZone: string } | undefined {
  const [pid, timeZone] = text.split('\n');
  return pid === undefined || !/^\d+$/u.test(pid) || !timeZone
    ? undefined
    : { pid: Number(pid), timeZone };
}

/** 一份請求。 */
export interface BackfillRequest {
  readonly from: number;
  readonly to: number;
  readonly dryRun: boolean;
}

/** 做完的結果。`dryRun` 時只數、不送：`labeled`、`skipped`、`failed` 都是 0。 */
export interface BackfillReport {
  /** 範圍內有要送分類題目的 thread 數。 */
  readonly threads: number;
  /** 範圍內要送分類的題目數，也就是要送（`dryRun`）或送了的分類請求數上限。 */
  readonly requests: number;
  readonly labeled: number;
  readonly skipped: number;
  readonly failed: number;
  /** 補不了的 thread 與理由（交不過去、讀不了）。 */
  readonly errors: readonly string[];
}

/** 讀回請求；形狀不對回 `undefined`。 */
export function parseBackfillRequest(value: unknown): BackfillRequest | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { from, to, dryRun } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || typeof dryRun !== 'boolean') {
    return undefined;
  }
  if ((from as number) >= (to as number)) return undefined;
  return { from: from as number, to: to as number, dryRun };
}

export interface BackfillSpoolOptions {
  readonly home: string;
  /** 這台 serve 的會話根；沒落盤就沒有東西可補。 */
  readonly store: SessionStore;
  readonly writer: TurnLabelWriter;
  /** 統計的時區（`turn-stats` 那一列）。 */
  readonly timeZone: string;
  readonly audit: AccountAudit;
  readonly warn: (line: string) => void;
  readonly pollMs?: number;
}

/**
 * 做一份請求：列出會話根裡每一份 root，冷讀找範圍內要送分類（沒標或該重貼）的題目；不是 `dryRun` 就一條一條交給寫者補。
 *
 * @param signal - 停止收件。開始前與每條 thread 前後都看一次，中止了就不做完、回 `undefined`；也交給寫者，手上那條 thread 的分類跟著中止。
 */
export async function runBackfill(
  options: Pick<BackfillSpoolOptions, 'home' | 'store' | 'writer'>,
  request: BackfillRequest,
  signal?: AbortSignal,
): Promise<BackfillReport | undefined> {
  const halted = (): boolean => signal?.aborted === true;
  if (halted()) return undefined;
  const { addedVersion } = await readTurnTopics(options.home);
  const listing = await options.store.list();
  let threads = 0;
  let requests = 0;
  const counts = { labeled: 0, skipped: 0, failed: 0 };
  const errors: string[] = [];
  for (const { header } of listing.sessions) {
    if (halted()) return undefined;
    if (header.parentSession !== undefined) continue;
    let pending: number;
    try {
      const events = await (await options.store.open(header.id, 'read')).read({ salvage: true });
      pending = unlabeledTurnsInRange(events, request.from, request.to, addedVersion).length;
    } catch (error) {
      errors.push(`${header.id}：讀不了（${String(error)}）`);
      continue;
    }
    if (pending === 0) continue;
    threads += 1;
    requests += pending;
    if (request.dryRun) continue;
    if (halted()) return undefined;
    const result = await options.writer.backfill(header.id, request.from, request.to, signal);
    if (halted()) return undefined;
    if (!result.ok) {
      errors.push(`${header.id}：${result.error}`);
      continue;
    }
    counts.labeled += result.counts.labeled;
    counts.skipped += result.counts.skipped;
    counts.failed += result.counts.failed;
  }
  return { threads, requests, ...counts, errors };
}

/**
 * 開始收件：每 `pollMs` 掃一次交件匣，一次做一份。第一次心跳寫完（或寫不進去、已經講過）才 resolve，
 * 所以 serve 起來之後命令列就看得到它在收。
 *
 * @returns 停止收件：手上那一題的分類中止，沒做完的請求放回交件匣。
 */
export async function startBackfillSpool(
  options: BackfillSpoolOptions,
): Promise<() => Promise<void>> {
  const dir = join(options.home, LABEL_BACKFILL_DIR);
  let stopped = false;
  const stopping = new AbortController();
  let running: Promise<void> = Promise.resolve();

  const heartbeat = async (): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeAtomic(join(dir, BACKFILL_ALIVE_FILE), aliveText(process.pid, options.timeZone));
  };

  const requeue = async (): Promise<void> => {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names.filter((entry) => entry.endsWith('.running.json'))) {
      const id = name.slice(0, -'.running.json'.length);
      await rename(join(dir, name), join(dir, `${id}.request.json`)).catch((error: unknown) =>
        options.warn(`[補標] 上一次沒做完的 ${id} 放不回去：${String(error)}`),
      );
    }
  };

  const scan = async (): Promise<void> => {
    const names = (await readdir(dir)).filter((name) => name.endsWith('.request.json')).sort();
    for (const name of names) {
      if (stopped) return;
      const id = name.slice(0, -'.request.json'.length);
      const claimed = join(dir, `${id}.running.json`);
      try {
        await rename(join(dir, name), claimed);
      } catch {
        continue;
      }
      const request = parseBackfillRequest(
        await readFile(claimed, 'utf8')
          .then((text) => JSON.parse(text) as unknown)
          .catch(() => undefined),
      );
      const report: BackfillReport | { readonly error: string } | undefined =
        request === undefined
          ? { error: '請求的形狀不對' }
          : await runBackfill(options, request, stopping.signal).catch((error: unknown) => ({
              error: String(error),
            }));
      if (report === undefined) {
        await rename(claimed, join(dir, `${id}.request.json`)).catch(() => undefined);
        return;
      }
      if (request !== undefined && !('error' in report)) {
        await options.audit
          .record({
            event: 'turn_label_backfill',
            from: request.from,
            to: request.to,
            dryRun: request.dryRun,
            threads: report.threads,
            requests: report.requests,
          })
          .catch((error: unknown) => options.warn(`[補標] 稽核紀錄寫不進去：${String(error)}`));
      }
      await writeAtomic(join(dir, `${id}.result.json`), JSON.stringify(report));
      await unlink(claimed).catch(() => undefined);
    }
  };

  // 上一輪還在做（補標一次可能很久）就不疊下一輪，只寫心跳：命令列照樣看得到 serve 還在。
  let busy = false;
  let beating: Promise<void> | undefined;
  const tick = (first = false): void => {
    if (stopped) return;
    if (beating === undefined) {
      beating = (first ? heartbeat().then(requeue) : heartbeat())
        .catch((error: unknown) => options.warn(`[補標] 交件匣的心跳寫不進去：${String(error)}`))
        .finally(() => {
          beating = undefined;
        });
    }
    if (busy) return;
    busy = true;
    running = beating
      .then(scan)
      .catch((error: unknown) => options.warn(`[補標] 交件匣掃不了：${String(error)}`))
      .finally(() => {
        busy = false;
      });
  };
  const timer = setInterval(tick, options.pollMs ?? BACKFILL_POLL_MS);
  tick(true);
  timer.unref();
  await beating;

  return async () => {
    stopped = true;
    stopping.abort();
    clearInterval(timer);
    await Promise.all([running, beating]);
    await unlink(join(dir, BACKFILL_ALIVE_FILE)).catch(() => undefined);
  };
}
