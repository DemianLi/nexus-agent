/**
 * 補標的**交件匣**（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）：命令列（`label-backfill-cli.ts`）把一份請求放進 home 底下的
 * `label-backfill/`，跑著的 serve（前台）撿起來，開成整台唯一的那一份工作（`label-backfill-job.ts`），做完把結果放回同一個目錄。
 *
 * **為什麼交給跑著的 serve，不在命令列裡自己送**：會話日誌一條 thread 只有一個寫者（寫租約在 serve 的行程手上），命令列直接追加會跟它搶；
 * 分類用的模型與憑證也都是 serve 那一份。所以命令列只負責交件與等結果，讀日誌、送分類、寫標籤都在 serve 裡，跟線上貼標走同一條路。
 *
 * **信任模型同 `account-cli`**：誰擁有那個 home、誰就能交件（目錄 `0700`、檔 `0600`）。交件匣不收帳號身分，稽核記 `byHostOwner`。
 *
 * ## 檔案
 *
 * - `<id>.request.json`：命令列放的 `{ from, to, dryRun }`（epoch 毫秒，`[from, to)`）。放下的那一刻（檔案的修改時間）之後才問的不算。
 *   開成工作之後才刪，工作的 `id` 就是它，所以中間死掉也不會做兩次、也不會漏。
 * - `<id>.result.json`：做完、停止或做不了的結果（原子寫入），見 {@link BackfillReport}。命令列讀完自己刪。
 * - `serve.alive`：serve 每一輪掃描時寫一次，第一行是自己的 pid，第二行是統計的時區（{@link aliveText}）。命令列看它判斷有沒有一個
 *   開了每輪標籤的 serve 在收件，只寫日期的範圍也照那個時區換算，不自己讀設定。
 *
 * ## 已經有一份在做
 *
 * 新交的當場回「已經有一份」，不排隊：排了就會有兩份名單、題目重疊。serve 起來時就在的（上一台沒撿，或 v0.8.0 以前做到一半留下的
 * `<id>.running.json`，放回成請求）沒有命令列在等，留著等手上那一份做完再開。試算不佔這個位子。
 *
 * @module
 */

import { mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { AccountAudit } from '../accounts/account-audit.js';
import { writeAtomic } from '../atomic-file.js';
import { LABEL_BACKFILL_DIR } from './label-backfill-job.js';
import type { BackfillReport, LabelBackfill } from './label-backfill-job.js';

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
  readonly backfill: LabelBackfill;
  /** 統計的時區（`turn-stats` 那一列）。 */
  readonly timeZone: string;
  readonly audit: AccountAudit;
  readonly warn: (line: string) => void;
  readonly pollMs?: number;
}

type Outcome = BackfillReport | { readonly error: string };

const REQUEST = '.request.json';

const nothing = (threads: number, requests: number, unreadable: number): BackfillReport => ({
  threads,
  requests,
  labeled: 0,
  skipped: 0,
  failed: 0,
  deleted: 0,
  stopped: false,
  errors: unreadable === 0 ? [] : [`有 ${String(unreadable)} 題的對話讀不了`],
});

/**
 * 開始收件：每 `pollMs` 掃一次交件匣。第一次心跳寫完（或寫不進去、已經講過）才 resolve，所以 serve 起來之後命令列就看得到它在收。
 *
 * @returns 停止收件。做到一半的那一份由 {@link LabelBackfill.close} 停。
 */
export async function startBackfillSpool(
  options: BackfillSpoolOptions,
): Promise<() => Promise<void>> {
  const { backfill, audit, warn } = options;
  const dir = join(options.home, LABEL_BACKFILL_DIR);
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  /** serve 起來時就在的請求：沒有命令列在等。 */
  const leftovers = new Set<string>();

  const heartbeat = async (): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeAtomic(join(dir, BACKFILL_ALIVE_FILE), aliveText(process.pid, options.timeZone));
  };

  const takeOver = async (): Promise<void> => {
    for (const name of await readdir(dir)) {
      if (name.endsWith(REQUEST)) leftovers.add(name);
      if (!name.endsWith('.running.json')) continue;
      const request = `${name.slice(0, -'.running.json'.length)}${REQUEST}`;
      await rename(join(dir, name), join(dir, request)).catch((error: unknown) =>
        warn(`[補標] 上一次沒做完的 ${name} 放不回去：${String(error)}`),
      );
      leftovers.add(request);
    }
  };

  /** @returns `undefined`：已經開成工作（結果由它交），或這一輪還做不了、留著。 */
  const take = async (
    id: string,
    request: BackfillRequest,
    leftover: boolean,
  ): Promise<{ readonly outcome?: Outcome; readonly keep?: true }> => {
    // 上一台開成工作、還沒刪請求就死了。
    if (backfill.status().job?.id === id) return {};
    const askedBefore = Math.floor((await stat(join(dir, `${id}${REQUEST}`))).mtimeMs) + 1;
    const range = { from: request.from, to: request.to };
    const count = async (): Promise<{ readonly outcome?: Outcome; readonly keep?: true }> => {
      const plan = await backfill.plan(range, askedBefore);
      if (plan.state === 'building') return { keep: true };
      if (plan.state === 'unavailable')
        return { outcome: { error: '對話資料讀不到，看伺服器日誌' } };
      const report = nothing(
        plan.conversations.length,
        plan.unlabeled + plan.relabel,
        plan.unreadable,
      );
      return { outcome: report };
    };
    if (request.dryRun) {
      const counted = await count();
      if (counted.outcome !== undefined && !('error' in counted.outcome)) {
        const { threads, requests } = counted.outcome;
        await audit
          .record({
            event: 'turn_label_backfill',
            action: 'dry-run',
            jobId: id,
            ...range,
            threads,
            requests,
            byHostOwner: true,
          })
          .catch((error: unknown) => warn(`[補標] 稽核紀錄寫不進去：${String(error)}`));
      }
      return counted;
    }
    const started = await backfill.start({ range, askedBefore, actor: 'host', id });
    if (started.ok) return {};
    switch (started.error) {
      case 'busy':
        return leftover
          ? { keep: true }
          : { outcome: { error: '已經有一份補標在做。等它做完，或到使用統計頁停掉它，再交一次' } };
      case 'nothing':
      case 'not_ready':
        // 沒有要送的，或還沒準備好、讀不到：跟試算同一個答案。
        return count();
      default:
        return { outcome: { error: '稽核紀錄或工作檔寫不進去，沒有開始' } };
    }
  };

  const scan = async (): Promise<void> => {
    const names = (await readdir(dir)).filter((name) => name.endsWith(REQUEST)).sort();
    for (const name of names) {
      if (stopped) return;
      const id = name.slice(0, -REQUEST.length);
      const path = join(dir, name);
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch {
        // 命令列等不及，收回去了。
        continue;
      }
      const request = parseBackfillRequest(jsonOf(text));
      const { outcome, keep } =
        request === undefined
          ? { outcome: { error: '請求的形狀不對' }, keep: undefined }
          : await take(id, request, leftovers.has(name)).catch((error: unknown) => ({
              outcome: { error: String(error) },
              keep: undefined,
            }));
      if (keep === true) continue;
      if (outcome !== undefined) {
        await writeAtomic(join(dir, `${id}.result.json`), JSON.stringify(outcome));
      }
      await unlink(path).catch(() => undefined);
    }
  };

  // 上一輪還沒掃完就不疊下一輪，只寫心跳：命令列照樣看得到 serve 還在。
  let busy = false;
  let beating: Promise<void> | undefined;
  const tick = (first = false): void => {
    if (stopped) return;
    if (beating === undefined) {
      beating = (first ? heartbeat().then(takeOver) : heartbeat())
        .catch((error: unknown) => warn(`[補標] 交件匣的心跳寫不進去：${String(error)}`))
        .finally(() => {
          beating = undefined;
        });
    }
    if (busy) return;
    busy = true;
    running = beating
      .then(scan)
      .catch((error: unknown) => warn(`[補標] 交件匣掃不了：${String(error)}`))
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
    clearInterval(timer);
    await Promise.all([running, beating]);
    await unlink(join(dir, BACKFILL_ALIVE_FILE)).catch(() => undefined);
  };
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
