import { afterEach, describe, expect, it } from 'vitest';

import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import { isBridgeEntry, resolveEntryModule } from './plugin-config.js';

const roots: LeafRoot[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose();
});

function tree(): LeafRoot['tree'] {
  const root = createLeafRoot();
  roots.push(root);
  return root.tree;
}

describe('組合模式的 memory 來源（#3622）', () => {
  it('照列記帳、撤自己那一筆；撤兩次不動別人的', () => {
    const kernel = tree();
    const first = kernel.adoptKernelMemorySource('a', '/a.md');
    kernel.adoptKernelMemorySource('b', '/b.md');
    expect(kernel.kernelMemorySources('a')).toEqual(['/a.md']);
    expect(kernel.kernelMemorySources('b')).toEqual(['/b.md']);
    first();
    first();
    expect(kernel.kernelMemorySources('a')).toEqual([]);
    expect(kernel.kernelMemorySources('b')).toEqual(['/b.md']);
  });

  it('路徑格式在登記時就驗，訊息帶列 id，什麼都不留下', () => {
    const kernel = tree();
    expect(() => kernel.adoptKernelMemorySource('a', 'AGENTS.md')).toThrow(
      /include:a.*不是絕對路徑/s,
    );
    expect(kernel.kernelMemorySources('a')).toEqual([]);
  });

  it('同一列登記同一路徑兩次，兩筆都在', () => {
    const kernel = tree();
    kernel.adoptKernelMemorySource('a', '/a.md');
    kernel.adoptKernelMemorySource('a', '/a.md');
    expect(kernel.kernelMemorySources('a')).toEqual(['/a.md', '/a.md']);
  });

  it('帶 default 外殼的 v2 模組：組合模式走 v2 列，單進程走外殼', async () => {
    const row = { id: 'memory', name: '@nexus/plugin-memory' };
    expect(isBridgeEntry(await resolveEntryModule(row, true))).toBe(true);
    expect(isBridgeEntry(await resolveEntryModule(row, false))).toBe(false);
    expect(isBridgeEntry(await resolveEntryModule(row))).toBe(false);
  });
});
