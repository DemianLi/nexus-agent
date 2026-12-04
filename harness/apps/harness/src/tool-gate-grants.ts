/**
 * 組合模式下哪幾顆插件拿得到工具閘門（`tools.gate` 與 `thread.gate`，#3465）。
 *
 * 內容是那一列的模組 specifier（`cordis.yml` 的 `name`）。不在表上的模組呼叫 `gate` 回 `Denied`：閘門能擋下任何一次工具呼叫、
 * 讀得到它的參數。樹上走 Cordis 的列不經這張表。
 *
 * @module
 */

/** 拿得到工具閘門的模組 specifier。 */
export type ToolGateGrants = ReadonlySet<string>;

/** 出廠的授權表。 */
export const DEFAULT_TOOL_GATE_GRANTS: ToolGateGrants = new Set(['@nexus/plugin-submit-record']);
