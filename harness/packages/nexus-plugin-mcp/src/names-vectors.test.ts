import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { publicToolName } from './names.js';

// 組合行程照同一份向量換算（`nexus-host` 的 `composition/mcp_check.rs`）：兩邊不一致時，人核准過的呼叫會對不上。
const vectors = JSON.parse(
  readFileSync(
    new URL('../../../native/sandbox-spawner/mcp-tool-name-vectors.json', import.meta.url),
    'utf8',
  ),
) as readonly { server: string; raw: string; name: string }[];

describe('public 工具名向量', () => {
  it('跟 publicToolName 逐筆相同', () => {
    expect(vectors.map((each) => publicToolName(each.server, each.raw))).toEqual(
      vectors.map((each) => each.name),
    );
  });
});
