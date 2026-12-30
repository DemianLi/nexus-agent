import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { expect, it } from 'vitest';

import * as core from './index.js';
import * as files from './session-files.js';

/** 從一個檔走遍相對路徑的執行期 import，收集走到的裸 specifier；`import type` 不算。 */
function bareImports(entry: string, seen = new Set<string>()): Set<string> {
  const bare = new Set<string>();
  if (seen.has(entry)) return bare;
  seen.add(entry);
  const source = readFileSync(entry, 'utf8');
  for (const [, specifier] of source.matchAll(
    /^(?:import|export) (?!type\b)[^;]*?from '([^']+)';/gmu,
  )) {
    if (specifier!.startsWith('.')) {
      const next = join(dirname(entry), specifier!.replace(/\.js$/u, '.ts'));
      for (const found of bareImports(next, seen)) bare.add(found);
    } else if (!specifier!.startsWith('node:')) bare.add(specifier!);
  }
  return bare;
}

it('不牽進 LangGraph 與 langchain：載入它的 worker 只多這幾個', () => {
  const here = join(import.meta.dirname, 'session-files.ts');
  expect([...bareImports(here)].sort()).toEqual(['@langchain/core/messages', '@nexus/brand']);
  // 走得到整包 core 牽進來的，證明上面那個不是因為沒走到。
  expect(bareImports(join(import.meta.dirname, 'index.ts'))).toContain('@langchain/langgraph');
});

it('跟 @nexus/core 是同一份', () => {
  for (const [name, value] of Object.entries(files)) {
    expect((core as Record<string, unknown>)[name], name).toBe(value);
  }
});
