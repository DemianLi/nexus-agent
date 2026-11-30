/**
 * 樹上內建列的清單（#3346）：**那 8 列的 id 與順序只在這裡寫一份**。
 *
 * 內建列是行程級的登記處或宿主給值的服務，每一列由 `@nexus/<名>/provider` 的一個提供者類別掛上去；插件不登記它們。
 * `PluginTree` 的建樹（`#build`）與沒有樹的 `mountDetached` 各自照這份清單交出每一列的提供者，
 * 少交一列編不過（`Record<BuiltinRowId, …>`）；`startup-audit.ts` 的必掛名單照它展開。
 * 提供者照舊每次掛載各建一份，這裡只管列的名字與次序。
 *
 * 這個檔不 import Cordis，也不 import 任何提供者模組，所以必掛名單與測試都能讀它。
 *
 * @module
 */

/**
 * 內建列的 id，**照建的順序**。只有樹有的兩列不在這裡：`include`（讀出貨的 `cordis.yml`）與 `session-durability`
 * （只在清單掛著落盤時才有）。
 */
export const BUILTIN_ROW_IDS = [
  'tools',
  'projections',
  'skill-sources',
  'commands',
  'approval-channel',
  'session-lookup',
  'fs',
  'pre-step',
] as const;

/** 內建列的 id 的聯集。 */
export type BuiltinRowId = (typeof BUILTIN_ROW_IDS)[number];
