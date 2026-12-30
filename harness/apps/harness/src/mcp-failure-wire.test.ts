import { MCP_FAILURE_CODES } from '@nexus/mcp-pool';
import { expect, it } from 'vitest';

/**
 * 網頁手寫同一份碼（`web/src/features/tool/mcp-failure.ts`）來決定只畫第一行。web 的產品碼不從 harness 取值，改了字串編譯不會紅，
 * 所以這裡寫字面值；改碼時兩邊與這裡要一起改。
 */
it('MCP 失敗的錯誤碼跟網頁認的同一份', () => {
  expect(Object.values(MCP_FAILURE_CODES)).toEqual([
    'MCP_UNREACHABLE',
    'MCP_INTERRUPTED',
    'MCP_TIMEOUT',
    'MCP_RESULT_UNUSABLE',
    'MCP_TOOL_GONE',
    'MCP_BUSY',
    'MCP_DISABLED',
  ]);
});
