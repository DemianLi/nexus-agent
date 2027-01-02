import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as codes from './tool-error-codes.js';
import { sessionDirectoryName } from './session-filename.js';

// 組合行程照這兩份算哪些 MCP 呼叫結果不明（`nexus-host` 的 `composition/unknown_calls.rs`）。
const shared = (file: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../../../native/sandbox-spawner/${file}`, import.meta.url), 'utf8'),
  );

describe('工具結果的錯誤碼表', () => {
  it('列了每一個 tool-error-codes.ts 的碼，一個碼只在一格', () => {
    const listed = Object.values(
      shared('session-log-outcome-codes.json') as Record<string, readonly string[]>,
    ).flat();
    const exported = Object.values(codes).filter((value) => typeof value === 'string');
    expect(exported.length).toBeGreaterThan(0);
    expect(listed).toEqual(expect.arrayContaining(exported));
    expect(new Set(listed).size).toBe(listed.length);
  });
});

describe('會話目錄名向量', () => {
  it('跟 sessionDirectoryName 逐筆相同', () => {
    const vectors = shared('session-directory-vectors.json') as readonly {
      id: string;
      directory: string;
    }[];
    expect(vectors.map(({ id }) => sessionDirectoryName(id))).toEqual(
      vectors.map(({ directory }) => directory),
    );
  });
});
