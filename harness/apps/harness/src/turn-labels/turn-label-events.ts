/**
 * 每輪標籤的三種日誌紀錄（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)），以及從一份 root 日誌讀出「哪一輪現在是什麼標籤」。
 *
 * **一輪**照 #3951 的「一次問答」口徑：使用者送出一則訊息算一輪，指到那一顆 root 的 `turn/start {kind:'message'}`（三種紀錄的 `turnSeq`）。
 * 核准之後續跑的 `resume` 輪算在同一題裡（停在核准點時重啟過也一樣）；`goal` 輪不是人送的，不算；輪中插話不開新輪，算在當下那一題裡。
 *
 * 三種都**寫在一輪之外**、不進模型，標 `ignorable`：不認得它們的舊 runtime 略過是對的，不升格式版本（同 `session/title-llm-response`）。
 *
 * @module
 */

import type { SessionEvent, SessionTitleLlmMessage, SessionTitleModelIdentity } from '@nexus/core';
import type { TurnLabelStatus } from '@nexus/wire';

/** 模型貼的或人改的一筆標籤。 */
export interface TurnLabelValue {
  /** 那一輪的 `turn/start {kind:'message'}` 的 `seq`。 */
  readonly turnSeq: number;
  /** 主題清單裡的一個 id，或 `other`。照 {@link topicsVersion} 那一版的清單解讀。 */
  readonly topic: string;
  readonly status: TurnLabelStatus;
  /** 貼標籤（或更正）那一刻的主題清單版本。清單改了，舊的標籤不重貼。 */
  readonly topicsVersion: number;
}

declare module '@nexus/core' {
  interface SessionEventMap {
    /**
     * 一次分類請求**送出之前**記下它送了什麼：系統提示、訊息（問題、截過的回答、主題清單都在裡面）都是真的送出去的那一份。
     * 模型後來失敗了，這一顆照樣留著；那一輪沒有 `turn/label`，統計時算「未標記」。
     */
    'turn/label-request': {
      readonly labeler: string;
      readonly turnSeq: number;
      readonly route: SessionTitleModelIdentity;
      readonly system: string;
      readonly messages: readonly SessionTitleLlmMessage[];
      readonly maxTokens: number;
      /** 這一次請求的推理強度；解不出等級就沒有這個 key。只進日誌，不影響送出的請求。 */
      readonly reasoningEffort?: string;
      readonly topicsVersion: number;
      /** 回答超過 `maxInputBytes` 被截掉尾端才送時是 `true`；沒截就沒有這個 key。 */
      readonly answerTruncated?: true;
    };
    /** 模型貼的標籤。同一輪最多一顆。 */
    'turn/label': TurnLabelValue;
    /**
     * 管理員人工更正。**追加，不覆蓋**模型的 `turn/label`；同一輪多筆時以最後一筆為準，有人工更正時統計以人工為準。
     * `by` 是改的人的帳號 id。
     */
    'turn/label-correction': TurnLabelValue & { readonly by: string };
  }
}

/** 一輪現在的標籤：人工更正的最後一筆，沒有就是模型的。 */
export interface EffectiveTurnLabel extends TurnLabelValue {
  readonly source: 'model' | 'correction';
}

/**
 * 從日誌讀出每一輪現在的標籤。
 *
 * @param events - root 日誌，依 `seq` 排好。
 * @returns `turnSeq` 對現在的標籤；沒貼過也沒改過的輪不在裡面。
 */
export function effectiveTurnLabels(
  events: readonly SessionEvent[],
): ReadonlyMap<number, EffectiveTurnLabel> {
  const labels = new Map<number, EffectiveTurnLabel>();
  for (const event of events) {
    if (event.type === 'turn/label') {
      const data = (event as SessionEvent<'turn/label'>).data;
      if (labels.get(data.turnSeq)?.source !== 'correction') {
        labels.set(data.turnSeq, { ...pick(data), source: 'model' });
      }
    } else if (event.type === 'turn/label-correction') {
      const data = (event as SessionEvent<'turn/label-correction'>).data;
      labels.set(data.turnSeq, { ...pick(data), source: 'correction' });
    }
  }
  return labels;
}

/** 這一輪有沒有模型的標籤或人工更正：有就不再送分類。 */
export function turnLabeled(events: readonly SessionEvent[], turnSeq: number): boolean {
  return events.some(
    (event) =>
      (event.type === 'turn/label' || event.type === 'turn/label-correction') &&
      (event as SessionEvent<'turn/label'>).data.turnSeq === turnSeq,
  );
}

function pick(data: TurnLabelValue): TurnLabelValue {
  return {
    turnSeq: data.turnSeq,
    topic: data.topic,
    status: data.status,
    topicsVersion: data.topicsVersion,
  };
}
