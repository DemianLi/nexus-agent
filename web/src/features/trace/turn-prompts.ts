/**
 * 每一輪開頭人說的那一句，給成本分頁當那一輪的標題。鍵是 `turn/start` 的 `seq`（`TokenMeterTurn.seq`）。
 *
 * 只認兩把確定的鍵，都是 `turn/start` 的 `seq`：即時人話的 `turnSeq`，或歷史開輪人話的 id `history-<seq>`
 * （harness 的 `conversation-history.ts`）。兩把都沒有的拿不到，呼叫端寫種類與時刻；照出現的先後去推會寫到別輪的話。
 *
 * @module
 */

import type { ConversationState } from '@nexus/wire';

import { itemsOf } from '@/features/trace/rows';

const HISTORY_ID = /^history-(\d+)$/;

/** 開每一輪的那一句：列的鍵（觀測分頁拿它把那一列收掉）與那句話。 */
export function turnOpeners(
  state: ConversationState,
): ReadonlyMap<number, { readonly key: string; readonly text: string }> {
  const openers = new Map<number, { readonly key: string; readonly text: string }>();
  for (const item of itemsOf(state)) {
    const { entry } = item;
    // 只認人話：子代理來信與通知也有 `history-` 的 id。
    if (entry.kind !== 'human' || entry.turnKeyStale) continue;
    const row = item.rows[0];
    if (row?.kind !== 'input' || row.summary === '') continue;
    const history = HISTORY_ID.exec(entry.id)?.[1];
    const seq = entry.turnSeq ?? (history === undefined ? undefined : Number(history));
    if (seq !== undefined) openers.set(seq, { key: row.key, text: row.summary });
  }
  return openers;
}

export function turnPrompts(state: ConversationState): ReadonlyMap<number, string> {
  return new Map([...turnOpeners(state)].map(([seq, opener]) => [seq, opener.text]));
}
