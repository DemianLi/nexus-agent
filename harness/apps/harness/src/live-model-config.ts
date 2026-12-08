/**
 * 宿主這一側對 `live-model` 那一列設定的用法。設定的 schema、型錄與出廠值在 `@nexus/plugin-model-live`（那一列的插件），這裡轉匯出給宿主各處用，
 * 另外放兩支只有宿主用得到的：把重試政策攤平成 `@nexus/core` 的執行參數、eval 用的「出廠設定只換模型 id」。
 *
 * @module
 */

import type { StreamRetryOptions } from '@nexus/core';
import { DEFAULT_LIVE_MODEL_ENTRY, findModelEntry, liveModelConfigSchema } from '@nexus/model';
import type { LiveModelConfig, ModelEntry } from '@nexus/model';

export { liveModelConfigSchema } from '@nexus/model';
export type { LiveModelConfig } from '@nexus/model';

/**
 * 把驗過的 `retryPolicy` 攤平成 `@nexus/core` 的執行參數（`mode` 只有 `normal`，沒有東西要帶）。
 *
 * @param policy - `live-model` 那一列驗過的 `retryPolicy`。
 * @returns 給 `streamRetry`、標題與摘要器生摘要那幾處的執行參數；**凍結的**（#1603）：`retryableCodes` 是複製後凍結的一份，
 *   誰在執行期寫它當場拋 `TypeError`，設定裡那個陣列不被凍到、之後改它也不連動。
 */
export function streamRetryOptionsOf(policy: LiveModelConfig['retryPolicy']): StreamRetryOptions {
  return Object.freeze({
    maxRetries: policy.maxRetries,
    initialDelayMs: policy.backoff.initialDelayMs,
    maxDelayMs: policy.backoff.maxDelayMs,
    jitterRatio: policy.backoff.jitterRatio,
    retryableCodes: Object.freeze([...policy.retryableCodes]),
  });
}

/**
 * eval 用的設定：出廠那一組，只換模型 id（`eval/*` 逐階傳各道階梯的 id，見 `eval/tiers.ts`）。
 *
 * 那些 id 多半不在出廠型錄裡，所以型錄裡沒有的就**合成一筆**：輸出上限沿用出廠那一筆（比較的是模型、不是設定），
 * 窗口取量過最小那顆的下限 131,007。這一筆只給 eval 用，產品路徑不走這裡。
 *
 * @param modelId - 要比的模型 id。
 * @returns 解好的設定。
 */
export function liveModelConfigForModel(modelId: string): LiveModelConfig {
  const defaults = liveModelConfigSchema.parse({});
  if (findModelEntry(defaults.models, modelId) !== undefined) {
    return liveModelConfigSchema.parse({ modelId });
  }
  const synthesized: ModelEntry = {
    id: modelId,
    contextWindow: 131_007,
    maxTokens: DEFAULT_LIVE_MODEL_ENTRY.maxTokens,
  };
  return liveModelConfigSchema.parse({ modelId, models: [...defaults.models, synthesized] });
}
