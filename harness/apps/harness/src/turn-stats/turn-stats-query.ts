/**
 * 每題一列的統計表的**查詢介面**（[#3951](https://github.com/DemianLi/nexus-agent/issues/3951)）：對話檢索與統計頁都經 {@link TurnStats} 拿，點之前和點之後的題數才會一樣。
 *
 * - **一題**的切法同 `../turn-labels/turn-label-llm.ts` 的 `labelableTurns`，分叉繼承來的不算。題目以 {@link TurnRef} 指名。
 * - **每個條件都套在同一題上**：{@link TurnStatsFilter} 的每一格都要成立，同一格裡的幾個值成立一個就算。
 * - 查詢之前先對帳，所以回的是「叫的那一刻」已經寫進日誌的；少了什麼寫在 {@link TurnStatsCoverage}。
 * - 還沒準備好馬上回 `building`，不等、也不給部分數字。
 *
 * @module
 */

import type { TurnLabelStatus } from '@nexus/wire';

/** 一題：哪條對話、那一顆 `turn/start {kind:'message'}` 的 `seq`。 */
export interface TurnRef {
  readonly threadId: string;
  readonly turnSeq: number;
}

/**
 * 一題的結果。
 *
 * - `completed`：跑完了（含撞到輸出上限、步數上限）。
 * - `failed`：`turn/failed`，或被規則擋下（`blocked`）。
 * - `interrupted`：使用者停止、逾時、跑到一半行程死了、停在核准點時被下一題蓋過。
 * - `open`：還沒收尾：正在跑，或停下來等人。
 */
export const TURN_OUTCOMES = ['completed', 'failed', 'interrupted', 'open'] as const;

export type TurnOutcome = (typeof TURN_OUTCOMES)[number];

export type TurnRating = 'positive' | 'negative';

/** 一條對話是誰的；`none` 是 header 沒記（帳號上線前的、主機擁有者開的）。 */
export type TurnOwner =
  | { readonly kind: 'account'; readonly userId: string }
  | { readonly kind: 'embed'; readonly embedder: string; readonly userId: string }
  | { readonly kind: 'none' };

/** 比對擁有者。省略 `userId`（與 `embedder`）就是那一種的全部。 */
export type TurnOwnerMatch =
  | { readonly kind: 'account'; readonly userId?: string }
  | { readonly kind: 'embed'; readonly embedder?: string; readonly userId?: string }
  | { readonly kind: 'none' };

/** 條件。省略的一格不篩；給空陣列就是一題都不符合。 */
export interface TurnStatsFilter {
  /** `YYYY-MM-DD`，照 {@link TurnStatsCoverage.timeZone} 切，看提問的時間。**頭尾兩天都包含**。 */
  readonly from?: string;
  readonly to?: string;
  /** 只算這一刻（epoch 毫秒，不含）以前問的。統計頁點過來時帶著 {@link TurnStatsCoverage.asOf}，之後才問的不算。 */
  readonly askedBefore?: number;
  readonly owners?: readonly TurnOwnerMatch[];
  /** 主題 id，照目前的清單換過（`resolveTopicIds`）：給併掉的 id 等於給它併入的那一個。 */
  readonly topics?: readonly string[];
  /** 有沒有貼標籤（`other` 算有）。 */
  readonly labeled?: boolean;
  readonly outcomes?: readonly TurnOutcome[];
  /** 答了沒。**只看 `completed` 的題目**：失敗、中斷、還沒收尾的一律不符合，不管模型貼了什麼。`['unanswered']` 就是「無法回答」。 */
  readonly statuses?: readonly TurnLabelStatus[];
  readonly ratings?: readonly TurnRating[];
  /** 子字串，比對提問與回答的原文（含後來被壓縮掉的、失敗題目的半段回答）。頭尾空白去掉，英文不分大小寫。 */
  readonly keyword?: string;
}

export const TURN_GROUPINGS = ['topic', 'day', 'week', 'month'] as const;

/** `week` 從星期一起算。 */
export type TurnGrouping = (typeof TURN_GROUPINGS)[number];

export interface TurnStatsQuery {
  readonly filter: TurnStatsFilter;
  /**
   * 叫的人看得到誰的。省略是全部。給了就只算這些，關鍵字也只比對這些；其餘符合條件的題數另外回在
   * {@link TurnStatsReady.outOfScopeTurns}。
   */
  readonly scope?: readonly TurnOwnerMatch[];
  readonly groupBy?: readonly TurnGrouping[];
  /** 順便帶回前幾段對話的列（跟題數同一次查完）。省略是 0。 */
  readonly firstConversations?: number;
}

/** 一段對話裡符合條件的題目，`turnSeqs` 由小到大。 */
export interface MatchedConversation {
  readonly threadId: string;
  readonly turnSeqs: readonly number[];
}

/** 一題的列。 */
export interface TurnRow extends TurnRef {
  /** 這條對話現在的標題，同會話列表；推不出來就沒有這一格。 */
  readonly title?: string;
  readonly askedAt: number;
  readonly owner: TurnOwner;
  /** 這條對話已刪除。 */
  readonly deleted: boolean;
  readonly outcome: TurnOutcome;
  /** 沒貼過就沒有這一格。 */
  readonly label?: {
    /** 照目前的清單換過的主題 id，一到五個。 */
    readonly topics: readonly string[];
    readonly status: TurnLabelStatus;
    readonly source: 'model' | 'correction';
    readonly topicsVersion: number;
  };
  readonly rating?: TurnRating;
  /** 等了幾毫秒：模型呼叫與工具執行的聯集，不含等人的時間。算不出來是 `null`。 */
  readonly waitMs: number | null;
  /** 提問的開頭，最多 {@link TURN_EXCERPT_CODE_POINTS} 個字。 */
  readonly question: string;
  /** 有關鍵字、而且這一題命中時：命中附近的一段。 */
  readonly match?: { readonly field: 'question' | 'answer'; readonly snippet: string };
}

/** {@link TurnRow} 的提問與片段最多幾個 code point。 */
export const TURN_EXCERPT_CODE_POINTS = 200;

/** 不重複的使用者，帳號與嵌入分開。嵌入身分以「嵌入方＋使用者代號」分。 */
export interface TurnUsers {
  readonly accounts: number;
  readonly embeds: number;
}

export interface TurnTotals {
  readonly turns: number;
  readonly conversations: number;
  readonly users: TurnUsers;
  /** 對話沒記擁有者的題數。 */
  readonly unattributedTurns: number;
  readonly outcomes: Readonly<Record<TurnOutcome, number>>;
  /** 只算 `completed` 而且有標籤的；`unanswered` 就是無法回答的題數。 */
  readonly statuses: Readonly<Record<TurnLabelStatus, number>>;
  readonly unlabeledTurns: number;
  readonly ratings: Readonly<Record<TurnRating, number>>;
  /** 等待時間的中位數；沒有一題算得出來是 `null`。 */
  readonly medianWaitMs: number | null;
}

export interface TurnGroup {
  /** 主題 id，或那一天、那一週的星期一、那個月一號（`YYYY-MM-DD`）。 */
  readonly key: string;
  readonly turns: number;
  readonly users: TurnUsers;
  /** 無法回答的題數。 */
  readonly unanswered: number;
}

/** 回的數字涵蓋了什麼、少了什麼。 */
export interface TurnStatsCoverage {
  /** 查的那一刻（epoch 毫秒）。 */
  readonly asOf: number;
  /** 日期照哪個時區切。 */
  readonly timeZone: string;
  /** 讀不了的對話：認得出是哪條的是 thread id，header 壞掉的是會話目錄名。以前讀過的留著上一次的列、照算；沒讀過的沒算進去。 */
  readonly unreadable: readonly string[];
  /** 沒在時限內把還沒落盤的寫完的對話行程有幾個。大於 0 就要註明「可能少了最近幾秒的提問」。 */
  readonly unflushed: number;
}

/** 還在整理：`total` 是 `null` 表示還沒數完有幾條。 */
export interface TurnStatsBuilding {
  readonly state: 'building';
  readonly done: number;
  readonly total: number | null;
}

/** 這台查不了：`no-session-log` 是沒開落盤；`failed` 是表開不起來或讀不到存放處，原因在伺服器日誌，下一次查詢會再試。 */
export interface TurnStatsUnavailable {
  readonly state: 'unavailable';
  readonly reason: 'no-session-log' | 'failed';
}

export interface TurnStatsReady extends TurnStatsCoverage {
  readonly state: 'ready';
  readonly totals: TurnTotals;
  /** 只有 `groupBy` 要的那幾種。`topic` 照題數由多到少，其餘照日期；沒有題目的日期不列。 */
  readonly groups: Readonly<Partial<Record<TurnGrouping, readonly TurnGroup[]>>>;
  /** 全部符合的對話，最近一題新的在前。分批載入時拿它固定是哪幾題、什麼順序，後面的批次交給 {@link TurnStats.rows}。 */
  readonly conversations: readonly MatchedConversation[];
  /** 前 `firstConversations` 段對話符合的每一題，順序同 `conversations`。 */
  readonly rows: readonly TurnRow[];
  /** 符合條件但不在 `scope` 裡的題數。沒給 `scope`，或條件有關鍵字、指定了使用者時沒有這一格：那個數字會洩漏別人寫過什麼。 */
  readonly outOfScopeTurns?: number;
}

export interface TurnRowsReady extends TurnStatsCoverage {
  readonly state: 'ready';
  /** 順序同要的；已經不在的不列。 */
  readonly rows: readonly TurnRow[];
}

/** 補貼標籤的範圍（[#4657](https://github.com/DemianLi/nexus-agent/issues/4657)），看提問的時間，epoch 毫秒。 */
export interface TurnBacklogQuery {
  /** 含。 */
  readonly from?: number;
  /** 不含；晚於查的那一刻就算到那一刻。 */
  readonly to?: number;
  /** 現在清單的 `addedVersion`：貼成 `other`、版本比它舊的要重貼。省略是都不重貼。 */
  readonly addedVersion?: number;
}

/**
 * 該貼標籤的題目：沒有標籤的，與要重貼的（同 `../turn-labels/turn-label-events.ts` 的 `needsLabel`）。
 * 預覽與真的開始補貼都從這裡拿，畫面上的次數才會跟送出去的一樣。
 */
export interface TurnBacklogReady {
  readonly state: 'ready';
  /** 送得出去的題目，最近有人問的對話在前；`turnSeqs` 由小到大。 */
  readonly conversations: readonly MatchedConversation[];
  /** 送得出去的裡面，還沒有標籤的與要重貼的各幾題。 */
  readonly unlabeled: number;
  readonly relabel: number;
  /** 送不出去的：對話已刪除、還沒收尾、日誌讀不了。一題只算在一格，照這個先後。 */
  readonly deleted: number;
  readonly open: number;
  readonly unreadable: number;
}

/** 條件不對（日期、關鍵字、數字）。訊息是中文，可以原樣給人看。 */
export class TurnStatsQueryError extends Error {
  override readonly name = 'TurnStatsQueryError';
}

/** 一台 serve 一份。三支都不拋資料面的失敗，回 `unavailable`。 */
export interface TurnStats {
  /** @throws {@link TurnStatsQueryError} */
  query(query: TurnStatsQuery): Promise<TurnStatsReady | TurnStatsBuilding | TurnStatsUnavailable>;
  /**
   * 照指名的題目拿現在的列（後面的批次）。權限由呼叫端照每一列的 `owner` 再判一次。
   *
   * @param keyword - 給了就算 {@link TurnRow.match}。
   * @throws {@link TurnStatsQueryError}
   */
  rows(
    refs: readonly TurnRef[],
    keyword?: string,
  ): Promise<TurnRowsReady | TurnStatsBuilding | TurnStatsUnavailable>;
  backlog(
    query: TurnBacklogQuery,
  ): Promise<TurnBacklogReady | TurnStatsBuilding | TurnStatsUnavailable>;
}
