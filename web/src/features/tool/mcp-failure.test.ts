// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { shownToolError } from '@/features/tool/mcp-failure';

const TEXT = 'Error: 「my_assets」目前連不上。可以稍後再問一次。\n\nThe call was not executed.';

describe('shownToolError', () => {
  it.each([
    'MCP_UNREACHABLE',
    'MCP_INTERRUPTED',
    'MCP_TIMEOUT',
    'MCP_RESULT_UNUSABLE',
    'MCP_TOOL_GONE',
    'MCP_BUSY',
    'MCP_DISABLED',
  ])('%s：只留第一行、去掉前綴，服務名的底線照樣', (code) => {
    expect(shownToolError(TEXT, code)).toBe('「my_assets」目前連不上。可以稍後再問一次。');
  });

  it('沒有碼（舊日誌、server 自己回的錯誤長得像）或別的碼：原文', () => {
    expect(shownToolError(TEXT, undefined)).toBe(TEXT);
    expect(shownToolError(TEXT, 'ABORTED')).toBe(TEXT);
  });
});
