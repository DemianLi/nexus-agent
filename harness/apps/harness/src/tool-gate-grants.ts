/**
 * 組合模式下哪幾顆插件拿得到工具閘門（`tools.gate`、`thread.gate` 與兩者的 `gateRules`，#3465、#2572）。
 *
 * 內容是那一列的模組 specifier（`cordis.yml` 的 `name`）。不在表上的模組呼叫 `gate` 或 `gateRules` 回 `Denied`：閘門能擋下任何一次工具呼叫，
 * 函式閘門還讀得到它的參數。樹上走 Cordis 的列不經這張表。
 *
 * @module
 */

export type ToolGateGrants = ReadonlySet<string>;

export const DEFAULT_TOOL_GATE_GRANTS: ToolGateGrants = new Set([
  '@nexus/plugin-mcp',
  '@nexus/plugin-submit-record',
]);
