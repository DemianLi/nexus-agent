/**
 * 每輪標籤的**主題清單**（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）：存在 home 底下的 `turn-topics.json`，管理員可改。
 *
 * - 檔不在就是出廠的那一份，版本 1；第一次改寫出版本 2。
 * - 主題只能停用或併入別的，不刪（少了現有 id 的改由路由擋下）。`addedVersion` 由這裡算。
 * - 改要帶 `ifVersion`：跟檔上的版本不同就不寫、回現在那一份（兩個管理員同時改，後送的那個看得到前一個改了什麼）。
 * - 管理網頁一次只做一個動作（{@link TurnTopicStore.apply}），套在排到它那一刻的清單上，不必帶版本。
 * - `addedVersion` 只在多了一個使用中的主題、或恢復停用的主題時往前；解除合併不算，不然一次合併再解除就會讓「其他」全部可以重貼。
 * - 寫者只有 front 一個行程，同一行程裡的改由 {@link TurnTopicStore} 排成一列；整份原子取代（`atomic-file.ts`）。
 * - 分類器**每一次分類前重讀**，所以改了之後的下一次分類就用新清單；舊的標籤留著舊版本號；哪些會重貼見 `turn-label-events.ts` 的 `needsLabel`。
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isActiveTopic, TurnTopicListSchema, TurnTopicsPutSchema } from '@nexus/wire';
import type { TurnTopic, TurnTopicAction, TurnTopicList } from '@nexus/wire';

import { isMissing, orIfAbsent, writeAtomic } from '../atomic-file.js';
import { applyTopicAction } from './topic-actions.js';
import type { TopicChange } from './topic-actions.js';

/** home 底下的檔名。 */
export const TURN_TOPICS_FILE = 'turn-topics.json';

/** 出廠的主題：公務機關內部問答常見的幾類。部署照自己的業務改。 */
export const DEFAULT_TURN_TOPICS: TurnTopicList = {
  version: 1,
  topics: [
    { id: 'policy', label: '法規與政策' },
    { id: 'procedure', label: '申辦流程' },
    { id: 'it-support', label: '資訊與系統操作' },
    { id: 'document', label: '文書與公文' },
    { id: 'data', label: '資料查詢與分析' },
    { id: 'general', label: '一般知識' },
  ],
};

/** 改的結果：寫成了，或版本對不上。 */
export type TurnTopicWriteResult =
  | { readonly ok: true; readonly list: TurnTopicList }
  | { readonly ok: false; readonly current: TurnTopicList };

/**
 * 讀 home 底下的主題清單。檔不在回出廠那一份；檔壞了拋（不悄悄退回出廠，免得貼上的標籤對不上管理員以為的清單）。
 *
 * @param home - harness home（`resolveHarnessHome`）。
 */
export async function readTurnTopics(home: string): Promise<TurnTopicList> {
  const raw = await orIfAbsent(
    () => readFile(join(home, TURN_TOPICS_FILE), 'utf8'),
    isMissing,
    undefined,
  );
  if (raw === undefined) return DEFAULT_TURN_TOPICS;
  return TurnTopicListSchema.parse(JSON.parse(raw));
}

/** 做一個動作的結果；沒做成時 `current` 是現在的清單。 */
export type TurnTopicApplyResult =
  | { readonly ok: true; readonly list: TurnTopicList }
  | (Extract<TopicChange, { ok: false }> & { readonly current: TurnTopicList })
  | { readonly ok: false; readonly error: 'refused' };

/** 一個 home 的主題清單寫者。 */
export interface TurnTopicStore {
  read(): Promise<TurnTopicList>;
  /**
   * 換掉整份清單。
   *
   * @param ifVersion - 送出的人看到的版本；跟現在的不同就不寫。
   */
  write(ifVersion: number, topics: readonly TurnTopic[]): Promise<TurnTopicWriteResult>;
  /**
   * 把一個動作套在現在的清單上。
   *
   * @param approve - 寫之前叫，給它改之前的版本與改完的清單（記稽核）；回 `false` 就不寫、回 `refused`。
   */
  apply(
    action: TurnTopicAction,
    approve: (ifVersion: number, topics: readonly TurnTopic[]) => Promise<boolean>,
  ): Promise<TurnTopicApplyResult>;
}

/**
 * 建一個寫者。同一個寫者上的 `write` 一次只跑一個，讀與比版本、寫檔之間不會插進另一個。
 *
 * @param home - harness home（`resolveHarnessHome`）。
 */
export function createTurnTopicStore(home: string): TurnTopicStore {
  let tail: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.catch(() => undefined);
    return next;
  };
  const save = async (
    current: TurnTopicList,
    topics: readonly TurnTopic[],
  ): Promise<TurnTopicList> => {
    const version = current.version + 1;
    const before = new Map(current.topics.map((topic) => [topic.id, topic]));
    const added = topics.some((topic) => {
      const was = before.get(topic.id);
      return isActiveTopic(topic) && (was === undefined || was.disabled === true);
    });
    const addedVersion = added ? version : current.addedVersion;
    const list = TurnTopicListSchema.parse({ version, addedVersion, topics });
    await writeAtomic(join(home, TURN_TOPICS_FILE), `${JSON.stringify(list, null, 2)}\n`);
    return list;
  };
  return {
    read: () => readTurnTopics(home),
    write: (ifVersion, topics) =>
      inTurn(async () => {
        const current = await readTurnTopics(home);
        if (current.version !== ifVersion) return { ok: false, current };
        return { ok: true, list: await save(current, topics) };
      }),
    apply: (action, approve) =>
      inTurn(async () => {
        const current = await readTurnTopics(home);
        const change = applyTopicAction(current, action);
        if (!change.ok) return { ...change, current };
        const { version } = current;
        const checked = TurnTopicsPutSchema.safeParse({
          ifVersion: version,
          topics: change.topics,
        });
        if (!checked.success) {
          const message = checked.error.issues[0]?.message ?? '清單不合規定';
          return { ok: false, error: 'invalid', message, current };
        }
        if (!(await approve(version, change.topics))) return { ok: false, error: 'refused' };
        return { ok: true, list: await save(current, change.topics) };
      }),
  };
}
