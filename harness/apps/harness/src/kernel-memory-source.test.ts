import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { isBridgeEntry, resolveEntryModule } from './plugin-config.js';

const roots: CordisRoot[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose();
});

function tree(kernel: boolean): CordisRoot['tree'] {
  const root = createCordisRoot();
  roots.push(root);
  if (kernel) root.tree.hostKernel();
  return root.tree;
}

describe('組合模式的 memory 來源（#3622）', () => {
  it('照列記帳、撤自己那一筆；撤兩次不動別人的', () => {
    const kernel = tree(true);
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
    const kernel = tree(true);
    expect(() => kernel.adoptKernelMemorySource('a', 'AGENTS.md')).toThrow(
      /include:a.*不是絕對路徑/s,
    );
    expect(kernel.kernelMemorySources('a')).toEqual([]);
  });

  it('同一列登記同一路徑兩次，兩筆都在', () => {
    const kernel = tree(true);
    kernel.adoptKernelMemorySource('a', '/a.md');
    kernel.adoptKernelMemorySource('a', '/a.md');
    expect(kernel.kernelMemorySources('a')).toEqual(['/a.md', '/a.md']);
  });

  it('沒開組合模式的樹拒收', () => {
    expect(() => tree(false).adoptKernelMemorySource('a', '/a.md')).toThrow('這棵樹沒開組合模式');
  });

  it('帶 default 外殼的 v2 模組：組合模式走 v2 列，單進程走外殼', async () => {
    const row = { id: 'memory', name: '@nexus/plugin-memory' };
    expect(isBridgeEntry(await resolveEntryModule(row, true))).toBe(true);
    expect(isBridgeEntry(await resolveEntryModule(row, false))).toBe(false);
    expect(isBridgeEntry(await resolveEntryModule(row))).toBe(false);
  });
});
