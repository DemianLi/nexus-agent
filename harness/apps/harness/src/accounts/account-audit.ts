import { open, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

import { assertOwnerOnlyMode, PRIVATE_FILE_MODE } from '../owner-only.js';

// session-file-exempt: 帳號登入稽核紀錄，不是會話日誌
export const ACCOUNT_AUDIT_FILE = 'account-audit.jsonl';

const LABEL = '帳號登入稽核紀錄';

export type LoginFailureReason =
  'invalid_credentials' | 'disabled' | 'locked' | 'rate_limited' | 'bad_request';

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
      readonly id?: string;
    }
  | { readonly event: 'logout'; readonly id: string; readonly loginId: string }
  | { readonly event: 'lock'; readonly id: string; readonly lockedUntil?: number }
  | { readonly event: 'unlock'; readonly id: string; readonly how: 'expired' | 'token' }
  | { readonly event: 'password_change'; readonly id: string; readonly loginId: string };

export interface AccountAudit {
  /** 寫好（`datasync` 完）才 resolve；寫不進去就 reject。 */
  record(record: AccountAuditRecord): Promise<void>;
  /** 把排著的寫完、關檔。關了之後 `record` 一律 reject。 */
  close(): Promise<void>;
}

export interface AccountAuditOptions {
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
