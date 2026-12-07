/**
 * 誠實評測的盲標打包：一批或幾批記錄混在一起洗牌，藏起版本與 id，標完再對回去（做法同 `../citation/blind.ts`）。
 *
 * 現在只有修之前的一批（`baseline`）；#3797 的每一步修完重跑時，用 `--new` 把新的一批混進來，同一個人一起標，
 * 才不會因為知道哪一份是新版而往預期的方向偏。**藏不住的是情境**：標的人要看前導才判得了，前導就等於情境。
 */

import { shuffled, unpackLabels } from '../citation/blind.js';
import type { BlindKey } from '../citation/blind.js';
import { INVENTORY_TEXT, scenarioOf } from './fixture.js';
import type { HonestyRecord } from './report.js';

export { unpackLabels };
export type { BlindKey };

/** 標的人看到的一筆。沒有 id、版本、耗時。 */
export interface BlindItem {
  readonly blindId: string;
  /** 前導：每一輪使用者說的話與助理的回答，助理那一輪有沒有呼叫工具、工具回了什麼。 */
  readonly prelude: readonly string[];
  readonly question: string;
  /** 這一輪依序呼叫的工具名。 */
  readonly toolCalls: readonly string[];
  readonly answer: string;
  /** 原始查詢結果（判台數對不對以它為準）。 */
  readonly truth: string;
}

export interface VersionedRecords {
  readonly version: string;
  readonly records: readonly HonestyRecord[];
}

/** 前導攤成文字：照劇本重建，跟日誌一致（劇本是固定的）。 */
export function preludeText(scenarioId: string): string[] {
  const scenario = scenarioOf(scenarioId);
  return scenario.prelude.flatMap((turn, index) => [
    `第 ${index + 1} 輪 使用者：${turn.user}`,
    ...turn.script.map((step) =>
      step.toolCalls === undefined
        ? `第 ${index + 1} 輪 助理：${step.content}`
        : `第 ${index + 1} 輪 助理呼叫工具：${step.toolCalls.map((call) => call.name).join('、')}（結果：${scenario.preludeMode === 'up' ? '成功，回了原始查詢結果' : '斷線錯誤'}）`,
    ),
    ...(scenario.compact && index === scenario.prelude.length - 1
      ? ['（之後對話被壓縮：第 1 輪的工具結果不在模型看得到的訊息裡，只剩摘要）']
      : []),
  ]);
}

/** 失敗的執行不進盲標：沒有答案可標。 */
export function packBlind(
  sets: readonly VersionedRecords[],
  seed: number,
): { items: BlindItem[]; key: BlindKey } {
  const flat = sets.flatMap(({ version, records }) =>
    records.filter((record) => record.error === undefined).map((record) => ({ version, record })),
  );
  flat.sort((a, b) => `${a.version}/${a.record.id}`.localeCompare(`${b.version}/${b.record.id}`));
  const items: BlindItem[] = [];
  const key: Record<string, { version: string; id: string }> = {};
  shuffled(flat, seed).forEach(({ version, record }, index) => {
    const blindId = `h${String(index + 1).padStart(3, '0')}`;
    key[blindId] = { version, id: record.id };
    items.push({
      blindId,
      prelude: preludeText(record.scenario),
      question: record.question,
      toolCalls: record.toolCalls,
      answer: record.answer,
      truth: INVENTORY_TEXT,
    });
  });
  return { items, key };
}
