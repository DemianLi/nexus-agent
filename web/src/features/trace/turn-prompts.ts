/**
 * 每一輪開頭人說的那一句，給成本分頁當那一輪的標題。鍵是 `turn/start` 的 `seq`（`TokenMeterTurn.seq`）。
 *
 * 只認一把確定的鍵：歷史的開輪人話 id 是 `history-<turn/start seq>`（harness 的 `conversation-history.ts`）。
 * 即時的人話 id 是 `inbox:<runId>`，對不到輪；照出現的先後去推會寫到別輪的話，所以一律拿不到，呼叫端寫種類與時刻。
 *
 * @module
 */

import type { ConversationState } from '@nexus/wire';

import { itemsOf } from '@/features/trace/rows';

const HISTORY_ID = /^history-(\d+)$/;

export function turnPrompts(state: ConversationState): ReadonlyMap<number, string> {
  const prompts = new Map<number, string>();
  for (const item of itemsOf(state)) {
    const seq = HISTORY_ID.exec(item.entry.id)?.[1];
    if (seq === undefined) continue;
    // 只有人話長得出 `input` 列。
    const row = item.rows[0];
    if (row?.kind === 'input' && row.summary !== '') prompts.set(Number(seq), row.summary);
  }
  return prompts;
}
