/**
 * 判得出原因的 MCP 失敗：harness 把給使用者看的那一句寫在結果第一行，後面是給模型看的，畫面只留第一行。
 *
 * 認錯誤碼不認字：server 自己回的錯誤沒有這些碼，寫得再像也照原文畫；舊日誌沒有碼，也照原文。
 */

/**
 * `@nexus/mcp-pool` 的 `MCP_FAILURE_CODES` 的值。web 的產品碼不從 harness 取值，所以手寫；harness 的 `mcp-failure-wire.test.ts`
 * 用字面值釘住產生者那一側，改值時要同改那邊。
 */
const MCP_FAILURE_CODES: ReadonlySet<string> = new Set([
  'MCP_UNREACHABLE',
  'MCP_INTERRUPTED',
  'MCP_TIMEOUT',
  'MCP_RESULT_UNUSABLE',
  'MCP_TOOL_GONE',
  'MCP_BUSY',
  'MCP_DISABLED',
]);

/** 工具失敗的結果共用的前綴（`@nexus/core` 的 `toolRefusal`）。 */
const ERROR_PREFIX = 'Error: ';

/** 失敗的工具要給人看的字：上面那幾種只有第一行、不帶前綴，其餘原樣。 */
export function shownToolError(error: string, code: string | undefined): string {
  if (code === undefined || !MCP_FAILURE_CODES.has(code)) return error;
  const [line = ''] = error.split('\n', 1);
  return line.startsWith(ERROR_PREFIX) ? line.slice(ERROR_PREFIX.length) : line;
}
