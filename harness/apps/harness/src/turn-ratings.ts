/**
 * 每一輪現在的評分：離線掃描（`eval/session-scan.ts`）與統計表（`turn-stats/`）共用。
 *
 * @module
 */

import { currentMessageFeedback, inheritedEventCount } from '@nexus/core/session-files';
import type { LegacyTurnFeedbackItem, MessageFeedbackItem, SessionEvent } from '@nexus/core';

/**
 * 輪 → 那一輪目前的評分。折疊是 `@nexus/core` 的 `currentMessageFeedback`，格式 10 前後兩種都讀。
 *
 * **一輪有好幾則回覆被評時點踩優先**，其次取後評的：按鈕只放在每一輪最後一則，但線上指得到任何一則
 * 回覆，而這裡要回答的是「這一輪有沒有被點踩」。
 *
 * 分叉繼承來的前綴裡的評分不算，同產品的評分插件：那是父會話的，掃父那一份時才算。
 *
 * @param events - root 那一份日誌的全部事件。
 * @returns 輪（起頭那顆 `turn/start` 的 `seq`）→ 那一筆。
 */
export function ratingsByTurn(
  events: readonly SessionEvent[],
): ReadonlyMap<number, MessageFeedbackItem | LegacyTurnFeedbackItem> {
  const byTurn = new Map<number, MessageFeedbackItem | LegacyTurnFeedbackItem>();
  for (const { item, turn } of currentMessageFeedback(events, inheritedEventCount(events))) {
    const held = byTurn.get(turn);
    const negative = item.rating === 'negative';
    const outranks =
      held === undefined ||
      (negative !== (held.rating === 'negative') ? negative : item.updatedAt >= held.updatedAt);
    if (outranks) byTurn.set(turn, item);
  }
  return byTurn;
}
