/**
 * 管理員跨帳號檢索對話、展開命中的題目、唯讀讀歷史（[#3952](https://github.com/DemianLi/nexus-agent/issues/3952)）。
 * server 在前台回答（`harness` 的 `conversation-search/conversation-search-routes.ts`），不經對話行程；web 只透過這裡拿。
 *
 * 三支都要帶 `content-type: application/json`，只給兩種管理員。看得到誰的對話見 ADR 0004〈對話〉。
 *
 * @module
 */

import { z } from 'zod';

import type { ThreadHistoryResult } from './protocol.js';
import { TURN_LABEL_STATUSES } from './turn-labels.js';
import type { TurnLabelStatus } from './turn-labels.js';

/**
 * `GET` 回 {@link ConversationSearchSettings}，不碰對話、不記稽核；`POST`，本文 {@link ConversationSearchRequest}：開始一次查詢，或載入
 * 同一次查詢的下一批。
 */
export const CONVERSATION_SEARCH_PATH = '/admin/conversation-search';

/** `POST`，本文 {@link ConversationTurnsRequest}：展開一段對話，看它命中的每一題。 */
export const CONVERSATION_TURNS_PATH = '/admin/conversation-search/turns';

/** `GET`，參數見 {@link ConversationHistoryQuery}：一頁唯讀歷史，直接讀日誌，已刪除的也讀得到。 */
export const CONVERSATION_HISTORY_PATH = '/admin/conversation-history';

/** 一批幾段對話。 */
export const CONVERSATION_BATCH_SIZE = 20;

/** 一次最多給幾個擁有者條件。 */
const MAX_OWNERS = 100;

/** 一題的結果：跑完、失敗、中斷、還沒收尾。 */
export const CONVERSATION_OUTCOMES = ['completed', 'failed', 'interrupted', 'open'] as const;

export type ConversationOutcome = (typeof CONVERSATION_OUTCOMES)[number];

export const CONVERSATION_RATINGS = ['positive', 'negative'] as const;

export type ConversationRating = (typeof CONVERSATION_RATINGS)[number];

/** 比對擁有者；省略 `userId`（與 `embedder`）就是那一種的全部。`none` 是沒記擁有者的。 */
const OwnerMatchSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('account'), userId: z.string().min(1).optional() }),
  z.strictObject({
    kind: z.literal('embed'),
    embedder: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
  }),
  z.strictObject({ kind: z.literal('none') }),
]);

/**
 * 條件。省略的一格不篩；每一格都要在**同一題**上成立，同一格裡的幾個值成立一個就算。
 *
 * - `from`、`to`：`YYYY-MM-DD`，頭尾都含，照回應的 `timeZone` 切。
 * - `askedBefore`：只算這一刻（epoch 毫秒，不含）以前問的。從統計點過來時帶統計的 `asOf`。
 * - `statuses`：只看跑完的題目。
 * - `labeled`：有沒有貼標籤。
 * - `keyword`：比對提問與回答的原文，英文不分大小寫。
 */
export const ConversationFilterSchema = z
  .strictObject({
    from: z.string().optional(),
    to: z.string().optional(),
    askedBefore: z.number().int().nonnegative().optional(),
    owners: z.array(OwnerMatchSchema).max(MAX_OWNERS).readonly().optional(),
    topics: z.array(z.string().min(1)).max(1000).readonly().optional(),
    labeled: z.boolean().optional(),
    outcomes: z
      .array(z.enum(CONVERSATION_OUTCOMES))
      .max(CONVERSATION_OUTCOMES.length)
      .readonly()
      .optional(),
    statuses: z
      .array(z.enum(TURN_LABEL_STATUSES))
      .max(TURN_LABEL_STATUSES.length)
      .readonly()
      .optional(),
    ratings: z
      .array(z.enum(CONVERSATION_RATINGS))
      .max(CONVERSATION_RATINGS.length)
      .readonly()
      .optional(),
    keyword: z.string().optional(),
  })
  .readonly();

export type ConversationFilter = z.infer<typeof ConversationFilterSchema>;

/** 開始一次查詢給 `filter`；載入後面的給上一批回的 `searchId` 與 `nextOffset`。 */
export const ConversationSearchRequestSchema = z.union([
  z.strictObject({ filter: ConversationFilterSchema }),
  z.strictObject({ searchId: z.string().min(1), offset: z.number().int().nonnegative() }),
]);

export type ConversationSearchRequest = z.infer<typeof ConversationSearchRequestSchema>;

export const ConversationTurnsRequestSchema = z.strictObject({
  searchId: z.string().min(1),
  threadId: z.string().min(1),
});

export type ConversationTurnsRequest = z.infer<typeof ConversationTurnsRequestSchema>;

/**
 * 唯讀歷史的參數。`turnSeq` 給了就從那一題所在的那一輪起、一路回到最新（這一段超過一頁的位元組上限時照上限切，
 * 往前翻才到那一題）；`beforeSeq`、`throughSeq` 同 `ThreadHistoryQuery`，往前翻時用。
 */
export interface ConversationHistoryQuery {
  readonly threadId: string;
  readonly turnSeq?: number;
  readonly beforeSeq?: number;
  readonly throughSeq?: number;
}

/** 查詢之前要知道的。 */
export interface ConversationSearchSettings {
  /** 日期照哪個時區切，IANA 名稱或 `UTC`。 */
  readonly timeZone: string;
}

/** 一條對話是誰的；`none` 是沒記擁有者。 */
export type ConversationOwner =
  | { readonly kind: 'account'; readonly userId: string }
  | { readonly kind: 'embed'; readonly embedder: string; readonly userId: string }
  | { readonly kind: 'none' };

/** 結果的一列。`turnSeq`、`askedAt`、`snippet` 是命中的題目裡最近的那一題。 */
export interface ConversationHit {
  readonly threadId: string;
  readonly title?: string;
  readonly owner: ConversationOwner;
  readonly deleted: boolean;
  readonly turnSeq: number;
  readonly askedAt: number;
  /** 命中的題目貼的主題，不重複，新的題目在前。 */
  readonly topics: readonly string[];
  /** 有關鍵字時是命中附近的一段，否則是提問的開頭。 */
  readonly snippet: string;
  /** 命中幾題。 */
  readonly matched: number;
}

export interface ConversationTurnLabel {
  readonly topics: readonly string[];
  readonly status: TurnLabelStatus;
  readonly source: 'model' | 'correction';
}

/** 展開後的一題。 */
export interface ConversationTurn {
  readonly turnSeq: number;
  readonly askedAt: number;
  readonly question: string;
  /** 有關鍵字、而且命中時：命中附近的一段。 */
  readonly match?: { readonly field: 'question' | 'answer'; readonly snippet: string };
  readonly outcome: ConversationOutcome;
  readonly label?: ConversationTurnLabel;
  readonly rating?: ConversationRating;
}

export interface ConversationTurnsResponse {
  readonly state: 'ready';
  /** 由舊到新。 */
  readonly turns: readonly ConversationTurn[];
}

/** 還在整理：`total` 是 `null` 表示還沒數完有幾條。 */
export interface ConversationSearchBuilding {
  readonly state: 'building';
  readonly done: number;
  readonly total: number | null;
}

/** 這台查不了：`no-session-log` 是沒開落盤，`failed` 是暫時讀不到（下一次會再試）。 */
export interface ConversationSearchUnavailable {
  readonly state: 'unavailable';
  readonly reason: 'no-session-log' | 'failed';
}

/** 一批結果。第一批另外帶 `summary`。 */
export interface ConversationSearchBatch {
  readonly state: 'ready';
  readonly searchId: string;
  readonly items: readonly ConversationHit[];
  /** 下一批從哪裡起；沒有了是 `null`。 */
  readonly nextOffset: number | null;
  readonly summary?: ConversationSearchSummary;
}

/** 整次查詢的數字：只算看得到的，是全部符合的，不是已經載入的。 */
export interface ConversationSearchSummary {
  readonly turns: number;
  readonly conversations: number;
  /** 你只看得到一部分人的對話。 */
  readonly restricted: boolean;
  /** `restricted` 時，符合條件、但你沒有權限看的題數。有關鍵字或指名使用者時沒有這一格：那個數字會洩漏別人寫過什麼。 */
  readonly outOfScopeTurns?: number;
  /** 查的那一刻（epoch 毫秒）。 */
  readonly asOf: number;
  /** 日期照哪個時區切。 */
  readonly timeZone: string;
  /** 有幾條對話讀不了（全站的，跟條件無關）。 */
  readonly unreadable: number;
  /** 有幾個對話行程沒在時限內寫完；大於 0 表示可能少了最近幾秒的題目。 */
  readonly unflushed: number;
}

export type ConversationSearchResponse =
  ConversationSearchBatch | ConversationSearchBuilding | ConversationSearchUnavailable;

export interface ConversationHistoryResponse {
  readonly title?: string;
  readonly owner: ConversationOwner;
  readonly deleted: boolean;
  readonly page: ThreadHistoryResult;
}

/**
 * 失敗的回應本文（`error` 是穩定的碼）：
 *
 * - `invalid`（400）：參數不對；`message` 說哪裡。
 * - `search_expired`（410）：這次查詢的結果 server 已經沒留著（重啟過，或之後又查了好幾次），要重新查。
 * - `thread_not_found`（404）：沒有這條對話，或你看不到它（兩種不分）。
 * - `audit_unavailable`（503）：稽核紀錄寫不進去，所以沒有給內容。
 * - `unreadable`（503）：這條對話的日誌讀不了。
 */
export type ConversationRouteError =
  | { readonly error: 'invalid'; readonly message: string }
  | { readonly error: 'search_expired' }
  | { readonly error: 'thread_not_found' }
  | { readonly error: 'audit_unavailable' }
  | { readonly error: 'unreadable' };
