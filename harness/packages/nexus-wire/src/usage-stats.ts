/**
 * 使用統計的數字（[#3953](https://github.com/DemianLi/nexus-agent/issues/3953)）。server 在前台回答
 * （`harness` 的 `conversation-search/usage-stats.ts`），只給兩種管理員，兩種看到的總數相同；只有數字，不記稽核。
 *
 * @module
 */

import type {
  ConversationOutcome,
  ConversationRating,
  ConversationSearchBuilding,
  ConversationSearchUnavailable,
} from './conversation-search.js';
import type { TurnLabelStatus } from './turn-labels.js';

/**
 * `GET`，帶 `content-type: application/json`。參數只收 `from`、`to`（`YYYY-MM-DD`，頭尾都含，省略就不限），別的一律 400：
 * 數字算的是全部的人，多收一個條件就能拿來猜別人寫過什麼。
 */
export const USAGE_STATS_PATH = '/admin/usage-stats';

/** 一天、一週（從星期一起）或一個月。沒有人問的不列。 */
export interface UsagePoint {
  /** 那一天、那一週的星期一、那個月一號，`YYYY-MM-DD`。 */
  readonly date: string;
  readonly turns: number;
  /** 不重複的使用者，帳號與嵌入合計。 */
  readonly users: number;
}

export interface UsageTopic {
  readonly id: string;
  /** 清單上的名稱；`other` 與清單上沒有的沒有這一格。 */
  readonly label?: string;
  readonly disabled: boolean;
  readonly turns: number;
  readonly unanswered: number;
}

export interface UsageStatsReady {
  readonly state: 'ready';
  /** 查的那一刻（epoch 毫秒）。點過去檢索時當成 `askedBefore`，之後才問的不算。 */
  readonly asOf: number;
  /** 現在會不會替新的題目貼標籤。 */
  readonly labeling: boolean;
  /** 有幾條對話讀不了。 */
  readonly unreadable: number;
  /** 有幾個對話行程沒在時限內寫完；大於 0 表示可能少了最近幾秒的題目。 */
  readonly unflushed: number;
  /** 提問次數，含失敗與中斷。 */
  readonly turns: number;
  /** 不重複的使用者。 */
  readonly users: { readonly accounts: number; readonly embeds: number };
  readonly outcomes: Readonly<Record<ConversationOutcome, number>>;
  /** 只算跑完而且有標籤的。 */
  readonly statuses: Readonly<Record<TurnLabelStatus, number>>;
  readonly unlabeledTurns: number;
  readonly unattributedTurns: number;
  readonly ratings: Readonly<Record<ConversationRating, number>>;
  /** 一題等多久的中位數；沒有一題算得出來是 `null`。 */
  readonly medianWaitMs: number | null;
  /** 題數由多到少，只列有題目的。一題可以有好幾個標籤。 */
  readonly topics: readonly UsageTopic[];
  readonly trend: Readonly<Record<'day' | 'week' | 'month', readonly UsagePoint[]>>;
}

export type UsageStatsResponse =
  UsageStatsReady | ConversationSearchBuilding | ConversationSearchUnavailable;
