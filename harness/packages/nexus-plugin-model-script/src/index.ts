/**
 * `@nexus/plugin-model-script`——**腳本模型供應端**（[#670](https://github.com/DemianLi/nexus-agent/issues/670)）：把一份固定的回合腳本
 * 當成一個可以被 `agent-default-model` 選到的供應端。出貨的 `cordis.yml` 放一列 id 為 `cli-script` 的（假模型的預設腳本，就是它的 config），
 * 測試與 CLI 零設定時用它。
 *
 * **要換腳本，覆寫 `cli-script` 的 `config.turns`**：
 *
 * ```yaml
 * - id: cli-script
 *   config:
 *     turns:
 *       - { content: '好。' }
 * ```
 *
 * single 與沒開 `composition` 的 per-thread 下也可以 `insert` 另一列、再把選擇列 `agent-default-model` 的 `provider` 指過去；組合模式下這樣不行
 * （模型列照內核的規則，列 id 要等於 manifest id），見 #3833。
 *
 * 腳本是資料：`content`、可選的 `toolCalls`（`name`／`args`／`id`）、`usage`、`error`、`tokenDelayMs`，欄位照宿主的 `ScriptedChatModel`。
 *
 * ## 形狀
 *
 * 具名匯出 `Config`／`manifest`（`contract: 'v2'`）／`plugin`／`apply`，相依是 `@nexus/sdk`、`@nexus/model` 與 `zod`，**沒有一行 `@nexus/core`**。
 * 只提供 `model.provider@1`：`create(options)` 用宿主交的建構函式 `build` 把腳本變成一顆 `ModelPort`
 * （實作 `ScriptedChatModel` 在宿主，它 import `@nexus/core`）。腳本沒有型錄，不提供 `model.catalog@1`。
 *
 * @module
 */

import { MODEL_PROVIDER_SERVICE, SCRIPT_MODEL_ID } from '@nexus/model';
import type { ModelPort } from '@nexus/model';
import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

const toolCallSchema = z.strictObject({
  name: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  id: z.string().min(1).optional(),
});

const turnSchema = z.strictObject({
  content: z.string(),
  toolCalls: z.array(toolCallSchema).optional(),
  usage: z.strictObject({ inputTokens: z.number(), outputTokens: z.number() }).optional(),
  error: z.string().optional(),
  tokenDelayMs: z.number().int().nonnegative().optional(),
});

/** 一格。腳本不能空：空腳本的第一次呼叫就耗盡，載入期擋掉比跑到才錯好讀。 */
export const scriptModelConfigSchema = z.strictObject({
  turns: z.array(turnSchema).min(1),
});

export type ScriptModelConfig = z.infer<typeof scriptModelConfigSchema>;

/** 一輪腳本。 */
export type ScriptTurn = ScriptModelConfig['turns'][number];

/** `model.provider@1` 的 `create` 收的選項。 */
export interface ScriptModelOptions {
  /** 宿主的建構函式：收腳本，回一顆 `ModelPort`。 */
  readonly build: (turns: readonly ScriptTurn[]) => ModelPort;
}

/** 腳本列提供的 `model.provider@1`。 */
export interface ScriptModelProvider {
  create(options: ScriptModelOptions): ModelPort;
}

/** 設定的 schema，與 {@link manifest}.config 是同一個物件。 */
export const Config = scriptModelConfigSchema;

const provider = defineProvide<ScriptModelProvider>()(
  MODEL_PROVIDER_SERVICE.name,
  MODEL_PROVIDER_SERVICE.version,
);

export const manifest = defineManifestV2({
  id: SCRIPT_MODEL_ID,
  version: '1.0.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [provider],
  consumes: [],
  config: scriptModelConfigSchema,
  // 每條 thread 組裝時才建模型，改了腳本新開的 thread 就用新的。
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

/**
 * 綁好腳本的 `model.provider@1`。腳本是設定的深拷貝、凍結：每次 `create` 拿到的是同一份，開著的 thread 不會被改到。
 *
 * @param config - 驗過的設定。
 * @returns 服務。
 */
export function scriptModelProvider(config: ScriptModelConfig): ScriptModelProvider {
  const turns = Object.freeze(config.turns.map((turn) => Object.freeze(structuredClone(turn))));
  return { create: (options) => options.build(turns) };
}

export const plugin = definePluginV2({
  manifest,
  apply(_handles, config) {
    return { [MODEL_PROVIDER_SERVICE.name]: scriptModelProvider(config) };
  },
});

export const apply = plugin.apply;
