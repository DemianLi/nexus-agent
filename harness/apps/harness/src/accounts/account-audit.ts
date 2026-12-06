/**
 * 帳號登入的稽核紀錄：`<home>/account-audit.jsonl`，一行一筆，只增不改。寫法照 `embed/audit.ts`：
 *
 * - **寫法**：整行 append、`datasync` 之後才算寫好；一次只寫一行（排隊）。只有前台行程寫，同一個 home 只有一台 serve（home 鎖）。檔 `0600`；已存在的檔權限過寬就拒絕啟動。
 * - **寫不進去**：呼叫端（`account-routes.ts`）照 500 回，不發一顆沒有紀錄的 cookie。
 * - **不記秘密**：密碼、符記、cookie 值與簽章都不記；登入 id 只是這次登入的隨機編號，不是 cookie。
 *   登入失敗只在帳號真的存在時記帳號 id：沒有這個帳號的請求，使用者常把密碼打進帳號欄，原樣記下來就把密碼寫進日誌了。
 * - **不帶雜湊鏈**：雜湊鏈在第二段補（ADR 0004）。
 *
 * 事件：`login`（`outcome` 是 `success` 或 `failure`，失敗帶 `reason`）、`logout`、`lock`、`unlock`、`password_change`。
 *
 * @module
 */

import { open, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

import { assertOwnerOnlyMode, PRIVATE_FILE_MODE } from '../owner-only.js';

/** 檔名，放在 harness home 底下。 */
// session-file-exempt: 帳號登入稽核紀錄，不是會話日誌
export const ACCOUNT_AUDIT_FILE = 'account-audit.jsonl';

const LABEL = '帳號登入稽核紀錄';

/** 登入怎麼失敗的。`rate_limited` 是速率限制擋下來的那一段（只記每段的第一次）。 */
export type LoginFailureReason =
  'invalid_credentials' | 'disabled' | 'locked' | 'rate_limited' | 'bad_request';

/** 登入走哪一條：密碼，或重設符記。 */
export type LoginMethod = 'password' | 'token';

export type AccountAuditRecord =
  | {
      readonly event: 'login';
      readonly outcome: 'success';
      readonly method: LoginMethod;
      readonly id: string;
      readonly loginId: string;
    }
  | {
      readonly event: 'login';
      readonly outcome: 'failure';
      readonly method: LoginMethod;
      readonly reason: LoginFailureReason;
      /** 只在帳號存在時才有。 */
      readonly id?: string;
    }
  | { readonly event: 'logout'; readonly id: string; readonly loginId: string }
  | { readonly event: 'lock'; readonly id: string; readonly lockedUntil?: number }
  | { readonly event: 'unlock'; readonly id: string; readonly how: 'expired' | 'token' }
  | { readonly event: 'password_change'; readonly id: string; readonly loginId: string };

/** 稽核紀錄的寫入端。 */
export interface AccountAudit {
  /** 寫好（`datasync` 完）才 resolve；寫不進去就 reject。 */
  record(record: AccountAuditRecord): Promise<void>;
  /** 把排著的寫完、關檔。關了之後 `record` 一律 reject。 */
  close(): Promise<void>;
}

export interface AccountAuditOptions {
  /** 現在幾點；測試換掉。 */
  readonly now?: () => number;
}

async function assertExistingIsPrivate(file: string): Promise<void> {
  try {
    assertOwnerOnlyMode(LABEL, file, (await stat(file)).mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return;
    throw error;
  }
}

/**
 * 打開稽核紀錄，沒有就建（`0600`）。
 *
 * @param file - 絕對路徑。
 * @throws 已存在的檔權限過寬，或打不開。
 */
export async function openAccountAudit(
  file: string,
  options: AccountAuditOptions = {},
): Promise<AccountAudit> {
  await assertExistingIsPrivate(file);
  const handle: FileHandle = await open(file, 'a', PRIVATE_FILE_MODE);
  const now = options.now ?? Date.now;
  let queue: Promise<void> = Promise.resolve();
  let closed = false;
  return {
    record(entry) {
      if (closed) return Promise.reject(new Error(`${LABEL}已關閉`));
      const line = `${JSON.stringify({ v: 1, at: new Date(now()).toISOString(), ...entry })}\n`;
      const write = queue.then(async () => {
        await handle.write(line);
        await handle.datasync();
      });
      queue = write.catch(() => undefined);
      return write;
    },
    async close() {
      if (closed) return;
      closed = true;
      await queue;
      await handle.close();
    },
  };
}
