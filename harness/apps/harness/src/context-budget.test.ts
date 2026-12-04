/**
 * 固定佔用的上限（#3515）：系統提示詞與內建工具 schema 的 token，完整版與嵌入版各自、兩項分開，都不超過上限。
 *
 * 地端窗口只有 32K，常駐的部分一長，留給對話的就少。MCP 與宿主頁的 `page__` 工具由部署端決定，不算在內。
 * token 用實際送出內容的位元組除以量到的比例估，跟模型的切詞有出入，所以這是回歸的絆索，不是地端的實數。
 */

import { describe, expect, it } from 'vitest';

import { type Block, bytesOf, FIXED_PROFILES, measureFixed } from './context-budget.fixture.js';

/** 兩項各自的上限（模型端的 `prompt_tokens`）。 */
const TOKEN_BUDGET = 3500;

/**
 * 送出內容的位元組 ÷ 模型端 token，在 `nemotron-3.5-lightning-30b-a3b` 上量的（#3515）：英文系統提示詞 4,414 B 是 990、
 * 4,295 B 是 966；瘦身後的工具 schema 10,496 B 是 3,375、8,862 B 是 2,910。取略低的值，估出來偏多。換模型或改回中文要重量。
 */
const SYSTEM_BYTES_PER_TOKEN = 4.4;
const TOOL_BYTES_PER_TOKEN = 3.04;

function report(label: string, bytes: number, ratio: number, blocks: readonly Block[]): string {
  return [
    `${label}：${bytes} B，約 ${Math.ceil(bytes / ratio)} token（上限 ${TOKEN_BUDGET}）`,
    ...[...blocks]
      .sort((a, b) => b.bytes - a.bytes)
      .map((block) => `  ${block.name} ${block.bytes} B`),
  ].join('\n');
}

describe('固定佔用的上限（#3515）', () => {
  it.each(FIXED_PROFILES)(
    '%s：系統提示詞與內建工具 schema 各自不超過上限',
    async (label, invocation) => {
      const fixed = await measureFixed(invocation);
      const systemBytes = bytesOf(fixed.systemText);
      const system = report(
        `${label}系統提示詞`,
        systemBytes,
        SYSTEM_BYTES_PER_TOKEN,
        fixed.system,
      );
      const tools = report(
        `${label}工具 schema`,
        fixed.toolsBytes,
        TOOL_BYTES_PER_TOKEN,
        fixed.tools,
      );
      process.stdout.write(`${system}\n${tools}\n`);
      expect(fixed.tools.length).toBeGreaterThan(10);
      expect(Math.ceil(systemBytes / SYSTEM_BYTES_PER_TOKEN), system).toBeLessThanOrEqual(
        TOKEN_BUDGET,
      );
      expect(Math.ceil(fixed.toolsBytes / TOOL_BYTES_PER_TOKEN), tools).toBeLessThanOrEqual(
        TOKEN_BUDGET,
      );
      // 回覆語言規則要在實際送出的系統提示詞裡；模型照不照做離線測不到。
      expect(fixed.systemText).toContain('Traditional Chinese (zh-TW)');
    },
  );
});
