/**
 * serve 的行程模型的**設定條目**（[#2341](https://github.com/DemianLi/nexus-agent/issues/2341)，設計 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/supervisor-1947-design-2026-11-03.md §八）。
 *
 * 形狀與載體同 [`./thread-title.ts`](./thread-title.ts) 的檔頭。這一顆自己的四件事：
 *
 * 1. **`mode`**：`per-thread` 是監督行程起一個前台、每條 thread 一個對話行程；`single` 是行程內的單一 server，
 *    出貨的 `serve` 拒絕它（見 `process-launcher.ts`）。預設 `per-thread`，`--process-model per-thread` 不改這一格的判斷，寫 `single` 照樣拒絕。`per-thread` 只在 Linux 起得來；沒給旗標時 macOS 與其他平台怎麼走見 `process-launcher.ts` 的
 *    `resolveProcessModel`。
 * 2. **`supervisorBinary`**：監督行程執行檔的絕對路徑。省略就從 harness 的位置往上找產物裡的 `native/nexus-supervisor`，
 *    同 spawner 的找法（`native-binary.ts` 的 `findNativeBinary`）：原始碼樹裡要放 `harness/native/`，repo 根或更上層的舊位置報錯。
 * 3. **`startTimeoutMs`**：交給監督行程的 `--start-timeout-ms`（`0` 是不判）。省略就不傳旗標，用監督行程的預設。只在 `per-thread` 下有作用。
 * 4. **`composition`**：預設 `false`。`true` 時監督行程帶 `--composition`，每條對話起一對（組合行程 `nexus-composition` 加葉子）；
 *    `nexus-composition` 要放在監督行程旁邊。只在 `per-thread` 下有作用；macOS 原生沒給旗標時，`per-thread` 加這一格是單一組合行程加宿主
 *    （`process-launcher.ts` 的 `composition`），關著就起不來。
 * 5. **消費者在任何組裝之前**：啟動器（`process-launcher.ts`）只疊層、不載模組（`composeDefaultEntries`），找到這一列就用這份
 *    schema 驗，再決定要不要換成監督行程。所以這一列的 `apply` 是空的；關掉它 `serve` 不啟動。
 *
 * @module
 */

import { isAbsolute } from 'node:path';

import { z } from 'zod';

import type { NexusPlugin, PluginRegistry } from '@nexus/core';

/** 這一列在訊息裡叫什麼。 */
export const PROCESS_MODEL_PLUGIN_NAME = 'process-model';

/** 清單上這一列的模組 specifier。 */
export const PROCESS_MODEL_ENTRY_NAME = '#settings/process-model';

export const PROCESS_MODELS = ['single', 'per-thread'] as const;

export type ProcessModel = (typeof PROCESS_MODELS)[number];

/** `strictObject`：多寫一個欄位是打錯字，同其他幾列。 */
export const processModelConfigSchema = z.strictObject({
  mode: z.enum(PROCESS_MODELS).default('per-thread'),
  supervisorBinary: z
    .string()
    .refine((path) => isAbsolute(path), { message: 'supervisorBinary 要是絕對路徑' })
    .optional(),
  startTimeoutMs: z.number().int().nonnegative().optional(),
  composition: z.boolean().default(false),
});

/** 驗過的設定。 */
export type ProcessModelConfig = z.infer<typeof processModelConfigSchema>;

/**
 * 組合模式開著沒有：`per-thread` 加 `composition: true`。啟動器、`plugin` 寫入口與對照快照都問這一支。
 *
 * @param mode - 實際跑（或設定寫）的行程模型。
 */
export const compositionModeOn = (
  mode: ProcessModel,
  setting: Pick<ProcessModelConfig, 'composition'>,
): boolean => mode === 'per-thread' && setting.composition;

/** 只講設定的那一顆，見檔頭。 */
export const processModelPlugin: NexusPlugin<ProcessModelConfig> = {
  name: PROCESS_MODEL_PLUGIN_NAME,
  Config: processModelConfigSchema,
  apply: (_registry: PluginRegistry, _config: ProcessModelConfig): void => {
    // 空的：組裝期沒有消費者。
  },
};

export default processModelPlugin;
