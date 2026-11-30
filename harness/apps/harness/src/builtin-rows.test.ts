/**
 * 內建列的清單（#3346）：8 列的 id 與順序只在 `builtin-rows.ts` 寫一份，必掛名單與樹都由它來。
 */

import { afterEach, describe, expect, it } from 'vitest';

import { BUILTIN_ROW_IDS } from './builtin-rows.js';
import { PluginTree } from './plugin-tree.js';
import { REQUIRED_TREE_ENTRY_IDS } from './startup-audit.js';

const trees: PluginTree[] = [];

afterEach(async () => {
  for (const tree of trees.splice(0)) await tree.dispose().catch(() => {});
});

describe('內建列清單', () => {
  it('八列，順序固定', () => {
    expect([...BUILTIN_ROW_IDS]).toEqual([
      'tools',
      'projections',
      'skill-sources',
      'commands',
      'approval-channel',
      'session-lookup',
      'fs',
      'pre-step',
    ]);
  });

  it('必掛名單的內容與展開前相同（相容層、入口、八列、include）', () => {
    expect([...REQUIRED_TREE_ENTRY_IDS]).toEqual([
      'nexus-compat',
      'cli',
      'serve',
      'tools',
      'projections',
      'skill-sources',
      'commands',
      'approval-channel',
      'session-lookup',
      'fs',
      'pre-step',
      'include',
    ]);
  });

  it('樹建起來時內建列就是清單上的那八列、照清單的順序', async () => {
    const tree = new PluginTree();
    trees.push(tree);
    const root = await tree.context();
    expect([...root.loader.entries()].map((entry) => entry.options.id)).toEqual([
      ...BUILTIN_ROW_IDS,
    ]);
  }, 60000);
});
