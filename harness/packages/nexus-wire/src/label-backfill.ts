/**
 * 補貼標籤（[#4657](https://github.com/DemianLi/nexus-agent/issues/4657)）：替沒有標籤的題目貼上，把貼成「其他」、之後清單又多了主題的重貼一次。
 * server 在前台回答（`harness` 的 `turn-labels/label-backfill-routes.ts`），只給兩種管理員。
 *
 * - **整台一份**：命令列開的也是它，誰都看得到、停得掉。
 * - 只有題數，沒有對話的 id：買方管理員讀不到的對話也算在裡面。
 *
 * @module
 */

import { z } from 'zod';

import type {
  ConversationSearchBuilding,
  ConversationSearchUnavailable,
} from './conversation-search.js';

/** 現在那一份（`GET`，回 {@link LabelBackfillStatus}）、開始與停止（`POST`，本文 {@link LabelBackfillCommand}，回同一個）。 */
export const LABEL_BACKFILL_PATH = '/admin/label-backfill';

/**
 * 要送幾題（`GET`，回 {@link LabelBackfillPreviewResponse}）。參數只收 `from`、`to`（`YYYY-MM-DD`，頭尾都含，省略就不限）與
 * `askedBefore`（epoch 毫秒，不含；之後才問的不算）。`GET` 都要帶 `content-type: application/json`。
 */
export const LABEL_BACKFILL_PREVIEW_PATH = '/admin/label-backfill/preview';

/** 要送的是 `unlabeled`＋`relabel`；其餘三格是這段期間也該貼、但現在貼不了的。 */
export interface LabelBackfillPreview {
  readonly state: 'ready';
  /** 會送的：還沒有標籤的題數。 */
  readonly unlabeled: number;
  /** 會送的：貼成「其他」、之後清單多了主題，要重貼的題數。 */
  readonly relabel: number;
  /** 對話已刪除，補不了的題數（含要重貼的）。 */
  readonly deleted: number;
  /** 還在跑或停下來等人，還不能貼的題數。 */
  readonly open: number;
  /** 對話的日誌讀不了，補不了的題數（含要重貼的）。 */
  readonly unreadable: number;
}

export type LabelBackfillPreviewResponse =
  LabelBackfillPreview | ConversationSearchBuilding | ConversationSearchUnavailable;

/**
 * - `running`：在做，或等著做（serve 剛起來、標籤功能關著時不會前進）。
 * - `stopped`：有人按了停止，不會再開始。
 * - `done`：每一題都有結果了。
 */
export type LabelBackfillState = 'running' | 'stopped' | 'done';

/** 每一題的結果。 */
export const LABEL_BACKFILL_OUTCOMES = ['labeled', 'skipped', 'failed', 'deleted'] as const;

/**
 * - `labeled`：貼上了。
 * - `skipped`：輪到時已經不用貼（有人更正、已經有標籤），或問題太長放不下。
 * - `failed`：模型沒回好，或那段對話一直打不開。
 * - `deleted`：輪到之前對話被刪除。
 */
export type LabelBackfillOutcome = (typeof LABEL_BACKFILL_OUTCOMES)[number];

export interface LabelBackfillJob {
  readonly id: string;
  readonly state: LabelBackfillState;
  /** 開始的人的帳號；`null` 是在主機上用命令列開始的。 */
  readonly by: string | null;
  /** `[from, to)`，epoch 毫秒；`null` 是那一頭不限。 */
  readonly from: number | null;
  readonly to: number | null;
  readonly startedAt: number;
  /** 按下的那一刻定下的題數。 */
  readonly total: number;
  readonly counts: Readonly<Record<LabelBackfillOutcome, number>>;
  /** 剩下的都暫時打不開（例如對話數到上限），過一會自己再試。 */
  readonly waiting: boolean;
  /** 停止或結束的稽核還沒寫進去，會再補記。 */
  readonly auditPending: boolean;
}

export interface LabelBackfillStatus {
  /** 這台現在能不能貼標籤；`false` 時不能開始，沒做完的也不會前進，但停得掉。 */
  readonly enabled: boolean;
  /** 在做的，或最後做的那一份；從沒做過是 `null`。 */
  readonly job: LabelBackfillJob | null;
}

const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);

/** `start` 的日期與 `askedBefore` 同預覽那一次；`expected` 是畫面上寫的題數，重算出來更多就不開始、回 `changed`。 */
export const LabelBackfillCommandSchema = z
  .discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('start'),
      from: DateSchema.optional(),
      to: DateSchema.optional(),
      askedBefore: z.number().int().nonnegative(),
      expected: z.number().int().positive(),
    }),
    z.strictObject({ action: z.literal('stop'), id: z.string().min(1) }),
  ])
  .readonly();

export type LabelBackfillCommand = z.infer<typeof LabelBackfillCommandSchema>;

/**
 * 失敗的回應本文：
 *
 * - `invalid`（400）：參數或本文不對；`message` 說哪裡。
 * - `disabled`（409）：標籤功能關著。
 * - `busy`（409）：已經有一份在做；`status` 是那一份。
 * - `changed`（409）：要送的比畫面上寫的多，沒有開始；重新讀一次預覽。
 * - `nothing`（409）：沒有要送的。
 * - `not_running`（409）：要停的那一份已經不在做了；`status` 是現在的。
 * - `not_ready`（503）：統計表還在整理，或讀不到。
 * - `unavailable`（503）：稽核紀錄或工作檔寫不進去，沒有開始。
 */
export type LabelBackfillRouteError =
  | { readonly error: 'invalid'; readonly message: string }
  | { readonly error: 'busy' | 'not_running'; readonly status: LabelBackfillStatus }
  | { readonly error: 'disabled' | 'changed' | 'nothing' | 'not_ready' | 'unavailable' };
