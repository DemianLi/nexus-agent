/**
 * 每輪主題與「答了沒」標籤的**設定條目**（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）。行為見 `../turn-labels/turn-label-llm.ts`。
 *
 * **這一顆不裝功能，只講設定**，`apply` 是空的，同 `thread-title-llm` 那一列：值由 `startupSetting` 在起動期讀出來，往下傳給建模型的那一段。
 *
 * ## 開或關
 *
 * 關掉這一列（`disabled: true`）就不送分類、不寫 `turn/label-request` 與 `turn/label`，也不收補標；掛沒掛由 `startupEntryMounted` 判。
 * 主題清單與人工更正的管理路由不看這一列，關著也照樣能改。**出廠是關的**：每一輪多送一個模型請求，
 * 部署要不要多背這份負擔由部署自己決定。沒帶 `--live` 也不掛，理由同標題（假模型的腳本是一格一格吃的）。
 *
 * ## 模型與推理
 *
 * 照 `thread-title-llm`：選配的 `modelId` 從 `live-model` 的型錄挑一筆，沒給就用 `live-model` 的預設模型；推理等級照標題的規則
 * （`@nexus/model` 的 `titleEffort`：宣告了 `off` 就關推理，否則送這一列的 `reasoningEffort`，沒設送那顆的 `defaultEffort`）。
 *
 * ## 跟標題那一列不一樣的兩格
 *
 * - `maxInputBytes` 只管問題加回答，超過時**截掉結尾**再送（先替回答保留四分之一），不是整輪不送：問答常常很長，整輪不送會讓「未標記」太多。
 * - `maxConcurrent`：全機同時進行的分類請求數（線上貼標與補標共用），超過的排隊；排隊超過 `timeoutMs` 就跳過、留成未標記。
 *
 * @module
 */

import { z } from 'zod';

import type { NexusPlugin, PluginRegistry } from '@nexus/core';
import { MAX_TIMER_DELAY_MS } from '@nexus/timeout';

import { TITLE_REASONING_MAX_OUTPUT_TOKENS } from './thread-title-llm.js';

/** 這一列在訊息裡叫什麼，也是 `turn/label-request` 的 `labeler`。 */
export const TURN_LABEL_LLM_PLUGIN_NAME = 'turn-label-llm';

/**
 * 輸出上限的預設：關得掉推理的模型。5 個 64 字的 id 的那一行 JSON 不到 400 位元組，一個 token 至少一個位元組。
 */
export const TURN_LABEL_MAX_OUTPUT_TOKENS = 512;

/** 同時進行的分類請求數上限的上限：標籤寧可漏，不搶主問答。 */
export const MAX_TURN_LABEL_CONCURRENCY = 16;

/** `strictObject`：多寫一個欄位是打錯字。 */
export const turnLabelLlmConfigSchema = z.strictObject({
  /** 問題加回答包成 JSON 最多幾個 UTF-8 位元組；超過就截結尾，先替回答保留四分之一。主題清單不算。 */
  maxInputBytes: z.number().int().positive().default(8192),
  /** 分類呼叫的 `max_tokens`。沒寫依模型而定，同 `thread-title-llm`（關不掉推理的模型留推理額度）。 */
  maxOutputTokens: z.number().int().positive().optional(),
  /** 分類在關不掉推理的模型上送的推理等級（那顆型錄條目宣告過的一級）。宣告了 `off` 的模型不看這一格。 */
  reasoningEffort: z.string().min(1).optional(),
  /** 分類改走 `live-model` 型錄裡的另一顆模型；省略就用 `live-model` 的預設模型。 */
  modelId: z.string().min(1).optional(),
  /** 排隊等名額的上限，也是從送出到收到的整段時限（毫秒），兩段各算各的。 */
  timeoutMs: z.number().int().positive().max(MAX_TIMER_DELAY_MS).default(60_000),
  /** 全機同時進行的分類請求數。 */
  maxConcurrent: z.number().int().positive().max(MAX_TURN_LABEL_CONCURRENCY).default(1),
});

/** 驗過的設定。 */
export type TurnLabelLlmConfig = z.infer<typeof turnLabelLlmConfigSchema>;

/**
 * 分類送到某顆模型的 `max_tokens`：這一列寫了就用它，沒寫看那顆關不關得掉推理（同 `thread-title-llm` 的 `titleMaxOutputTokens`）。
 *
 * @param cannotTurnOff - 那顆關不掉推理（`@nexus/model` 的 `reasoningCannotBeOff`）。
 */
export function labelMaxOutputTokens(config: TurnLabelLlmConfig, cannotTurnOff: boolean): number {
  return (
    config.maxOutputTokens ??
    (cannotTurnOff ? TITLE_REASONING_MAX_OUTPUT_TOKENS : TURN_LABEL_MAX_OUTPUT_TOKENS)
  );
}

/** 只講設定的那一顆，見檔頭。 */
export const turnLabelLlmPlugin: NexusPlugin<TurnLabelLlmConfig> = {
  name: TURN_LABEL_LLM_PLUGIN_NAME,
  Config: turnLabelLlmConfigSchema,
  apply: (_registry: PluginRegistry, _config: TurnLabelLlmConfig): void => {
    // 空的：組裝期沒有消費者。
  },
};

export default turnLabelLlmPlugin;
