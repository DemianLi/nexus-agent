import { open, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

import type {
  AccountRole,
  ConversationFilter,
  McpConnection,
  McpServerActionName,
  TurnLabelStatus,
  TurnTopic,
} from '@nexus/wire';

import { assertOwnerOnlyMode, PRIVATE_FILE_MODE } from '../owner-only.js';

// session-file-exempt: 帳號登入與帳號異動的稽核紀錄，不是會話日誌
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
  | { readonly event: 'password_change'; readonly id: string; readonly loginId: string }
  | ({
      readonly event: 'account_create';
      readonly role: AccountRole;
    } & AccountChangeActor)
  | ({ readonly event: 'account_disable' | 'account_enable' } & AccountChangeActor)
  | ({ readonly event: 'reset_token_issue'; readonly expiresAt: number } & AccountChangeActor)
  | ({
      readonly event: 'turn_topics_update';
      /** 改之前的版本；改成的版本是它加一。 */
      readonly ifVersion: number;
      readonly topics: readonly TurnTopic[];
    } & TurnLabelActor)
  | ({
      readonly event: 'turn_label_correct';
      readonly threadId: string;
      readonly turnSeq: number;
      readonly topics?: readonly string[];
      readonly status?: TurnLabelStatus;
    } & TurnLabelActor)
  | LabelBackfillRecord
  | ConversationReadRecord
  | LogDownloadRecord
  | McpControlRecord;

/**
 * MCP 連線管理：`mcp_control`（誰要對哪台做什麼）與 `mcp_control_result`（結果）。`by`、`byLoginId` 同 {@link AccountChangeActor}。
 */
export type McpControlRecord =
  | ({ readonly event: 'mcp_control' } & McpControlTarget)
  | ({ readonly event: 'mcp_control_result' } & McpControlTarget &
      (
        | { readonly outcome: 'ok'; readonly connections: readonly AuditedMcpConnection[] }
        | { readonly outcome: 'refused' | 'unavailable'; readonly message: string }
      ));

/** 只記這四個欄位，不記失敗的原因。 */
export type AuditedMcpConnection = Pick<
  McpConnection,
  'label' | 'status' | 'attempt' | 'maxAttempts'
>;

interface McpControlTarget {
  readonly server: string;
  readonly action: 'status' | McpServerActionName;
  readonly by: string;
  readonly byLoginId: string;
}

/**
 * 管理員在使用統計頁看到別人寫的字（#3952）：一批檢索結果、展開一段對話命中的題目、唯讀檢視的一頁。
 * `by`、`byLoginId` 同 {@link AccountChangeActor}。
 */
export type ConversationReadRecord = {
  readonly by: string;
  readonly byLoginId: string;
} & (
  | {
      readonly event: 'conversation_search';
      readonly searchId: string;
      /** 全部條件，含關鍵字。 */
      readonly filter: ConversationFilter;
      /** 這一批從第幾段起。 */
      readonly offset: number;
      /** 這一批列出的每一段，含自己的。 */
      readonly threadIds: readonly string[];
    }
  | {
      readonly event: 'conversation_turns';
      readonly searchId: string;
      readonly threadId: string;
      readonly turnSeqs: readonly number[];
    }
  | {
      readonly event: 'conversation_view';
      readonly threadId: string;
      /** 從哪一題點進來的。 */
      readonly turnSeq?: number;
      /** 往前翻的那一頁：這個 `seq` 之前的。 */
      readonly beforeSeq?: number;
    }
);

/** 下載一條 thread 的會話日誌（`GET /threads/:id/log`）：哪條、多少位元組、誰。主機擁有者沒有帳號，記 `byHostOwner`。 */
export type LogDownloadRecord = {
  readonly event: 'log_download';
  readonly threadId: string;
  readonly bytes: number;
} & ({ readonly by: string; readonly byLoginId: string } | { readonly byHostOwner: true });

/**
 * 補貼標籤（#4657）：開始、停止、結束各一筆，同一份的 `jobId` 一樣，serve 重啟接著做也不換。`from`、`to` 是 `[from, to)`，epoch 毫秒，
 * `null` 是那一頭不限。停止與結束當下寫不進去、之後補記的有 `occurredAt`（發生的時刻，epoch 毫秒）。`dry-run` 是命令列的試算，沒有送。
 */
export type LabelBackfillRecord = {
  readonly event: 'turn_label_backfill';
  readonly occurredAt?: number;
} & (
  | ({
      readonly action: 'start' | 'dry-run';
      readonly jobId: string;
      readonly from: number | null;
      readonly to: number | null;
      readonly threads: number;
      readonly requests: number;
    } & LabelBackfillActor)
  | ({ readonly action: 'stop'; readonly jobId: string } & LabelBackfillActor)
  | {
      readonly action: 'end';
      readonly jobId: string;
      readonly outcome: 'done' | 'stopped';
      readonly labeled: number;
      readonly skipped: number;
      readonly failed: number;
      readonly deleted: number;
    }
);

/** 管理網頁上的是帳號；命令列沒有帳號，記 `byHostOwner`。 */
type LabelBackfillActor = TurnLabelActor | { readonly byHostOwner: true };

/**
 * 每輪標籤的寫入（#3950）是誰做的：`by`、`byLoginId` 同 {@link AccountChangeActor}，只是沒有被動的帳號。
 */
export interface TurnLabelActor {
  readonly by: string;
  readonly byLoginId: string;
}

/** 管理員動帳號的紀錄：`id` 是被動的帳號，`by`、`byLoginId` 是動手的人與那一次登入。符記的值不記。 */
export interface AccountChangeActor {
  readonly id: string;
  readonly by: string;
  readonly byLoginId: string;
}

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
