/**
 * 每步平行工具呼叫上限的**設定條目**（[#711](https://github.com/DemianLi/nexus-agent/issues/711) 第 1 步）：模型在同一步
 * 吐出多顆工具呼叫時，同時在跑的最多幾顆。欄位名 `maxParallelToolCalls`，預設 10。
 *
 * **消費點在組裝期**（`agent-factory.ts`，跑在 `loadPlugins` 之後），同 `recursion-limit`：`apply` 把驗過的值提供成
 * {@link MAX_PARALLEL_TOOL_CALLS_SERVICE}，組裝點去讀，帶進 LangGraph 的 `maxConcurrency`（pregel 每一步同時起跑的
 * task 上限；工具呼叫各是一個 task）。這一格基座表達得出來，所以**上限本身沒有偏離**。實測：一次性 `task` 子代理吃到
 * 同一個值（`maxConcurrency` 隨執行脈絡流進子圖）；背景子代理的圖由組裝點另外
 * 帶上同一個值。
 *
 * ## 三件事
 *
 * 0. **上限 1 由屏障承擔，LangGraph 的 `maxConcurrency` 墊在 2 以上。**（`1` 就是串行；為什麼 `maxConcurrency: 1` 表達不出來——LangGraph `pregel/runner.js` 的 `_executeTasksWithRetry` 迴圈
 *    條件是「還沒起跑過，或還有在跑的」（`@langchain/langgraph` 1.4.12 第 136 行，最新的 1.4.18 同一行沒變）。
 *    `maxConcurrency: 1` 時第一顆跑完、在跑的清空，迴圈就出去了：那一步其餘的工具呼叫**沒跑、沒有 ToolMessage、不報錯**，
 *    那一輪靜靜收掉。2 以上不會清空（每收一顆還剩 k−1 顆在跑，下一圈補滿）。退到什麼——上限 1 時 `maxConcurrency` 仍帶 2
 *    （{@link MIN_LANGGRAPH_MAX_CONCURRENCY}），**串行由 #711 第 2 步的獨佔屏障做**：`fold` 的 `serialToolCalls` 讓每一顆
 *    都當獨佔，同一步的呼叫一顆一顆照模型給的順序跑，前面的落定後面的才開始。）出廠值 10 不受影響。
 *    `max-parallel-tool-calls.test.ts` 有一條直接對基座的絆索：它紅了就是上游修好了，`maxConcurrency` 的墊底可以拿掉。
 *    **兩個機制的邊界**：屏障是一個 agent 一份（root 與每個子代理各自串行），上限 1 管的是「同一步的呼叫」，不是全樹同時只有一顆
 *    在跑——兩顆 `task` 派出去的兩個子代理，各自的工具呼叫仍可以同時進行。
 *
 * 1. **每條 thread 組裝時讀一次：改值之後新開的 thread 用新值，開著的 thread 不動**。
 *    `maxConcurrency` 每次 invoke 都能傳，所以對一條開著的 thread 不能熱改不是基座表達不出來，缺的是設定層的熱重載——
 *    那是 [#46](https://github.com/DemianLi/nexus-agent/issues/46) Out of scope 已經寫明不接的（「`!!js` 運算式與熱重載：
 *    grilling 決定不接」）。這是既有的範圍決定，不是技術偏離。
 * 2. **上限之外的另一半是「平行安全／獨佔」的分類與屏障**（#711 第 2 步），在 `@nexus/core` 的 `tool-barrier.ts`，不在這一列：
 *    只有宣告了 `isConcurrencySafe` 的工具重疊，其餘一顆一顆照模型順序跑。這一列管的是「重疊的那一類最多幾顆」。
 *
 * ## 這一列關不掉
 *
 * 理由同 `recursion-limit`：關掉在機制上確實會讓服務消失，但組裝點接著就落回內建的 10——**護欄還在**，讀起來卻像把上限
 * 解除了（基座自己那層是不限）。所以 `disabled: true` 在載入期當場拋（`plugin-config.ts` 的 `PROTECTED_ENTRY_REASONS`）。
 *
 * @module
 */

import { z } from 'zod';

import type { NexusPlugin, PluginRegistry } from '@nexus/core';

/** 這一列在訊息裡叫什麼。 */
export const AGENT_LOOP_PLUGIN_NAME = 'agent-loop';

/** 驗過的上限，由 `#settings/agent-loop` 提供。 */
export const MAX_PARALLEL_TOOL_CALLS_SERVICE = 'maxParallelToolCalls';

/** 每步同時在跑的工具呼叫上限的內建值。 */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10;

/** 這一格收的最小值：`1` 就是串行，由屏障做，見檔頭「三件事」第 0 條。 */
export const MIN_MAX_PARALLEL_TOOL_CALLS = 1;

/** 帶進 LangGraph `maxConcurrency` 的下限：1 會把第一顆之後的呼叫靜靜丟掉，見檔頭第 0 條。 */
export const MIN_LANGGRAPH_MAX_CONCURRENCY = 2;

/** 一格。`strictObject`：多寫一個欄位是打錯字，不是擴充點。整數且至少 1：0、負數、小數在載入期就擋。 */
export const agentLoopConfigSchema = z.strictObject({
  maxParallelToolCalls: z
    .number()
    .int()
    .min(MIN_MAX_PARALLEL_TOOL_CALLS, {
      message: 'maxParallelToolCalls must be an integer of at least 1 (1 means serial)',
    })
    .default(DEFAULT_MAX_PARALLEL_TOOL_CALLS),
});

/** 驗過的設定。 */
export type AgentLoopConfig = z.infer<typeof agentLoopConfigSchema>;

declare module '@nexus/core' {
  interface NexusServices {
    /**
     * 每步同時在跑的工具呼叫上限，由 `#settings/agent-loop` 提供（#711）。沒人提供時組裝點用
     * {@link DEFAULT_MAX_PARALLEL_TOOL_CALLS}，見 `settings/agent-loop.ts` 檔頭。
     */
    maxParallelToolCalls: number;
  }
}

/** 只講設定的那一顆：把值提供成服務，見檔頭。 */
export const agentLoopPlugin: NexusPlugin<AgentLoopConfig> = {
  name: AGENT_LOOP_PLUGIN_NAME,
  Config: agentLoopConfigSchema,
  apply: (registry: PluginRegistry, config: AgentLoopConfig): void => {
    registry.services.provide(MAX_PARALLEL_TOOL_CALLS_SERVICE, config.maxParallelToolCalls);
  },
};

export default agentLoopPlugin;
