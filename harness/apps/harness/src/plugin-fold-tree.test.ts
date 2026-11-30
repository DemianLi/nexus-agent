/**
 * 折疊的兩條路徑上，#3346 要釘住或重現的兩件事（量具是夾具函式插件 `fold-probe.fixture.ts`，真的 Loader、真的提供者）：
 *
 * 1. 走樹、授權表自己帶：一列提供 `goals` 服務、又登記讀它的 thread 來源，來源在同一次折疊裡讀得到那一列剛提供的服務
 *    （沒有樹的路徑只認出廠的授權表，所以這一條只能走樹）。
 * 2. 沒有樹時兩列登記同一個投影 key：重現 `mountDetached` 每一列各掛一次、不做「只交給一列」之後，第二列折進 thread 的註冊表時的結局。
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadPlugins } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';

import { loadPluginConfig } from './plugin-config.js';
import { PluginTree } from './plugin-tree.js';

const SPECIFIER = new URL('./fold-probe.fixture.ts', import.meta.url).href;
const temporary: string[] = [];
const trees: PluginTree[] = [];

afterEach(async () => {
  for (const tree of trees.splice(0)) await tree.dispose().catch(() => {});
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>)['__foldProbe'];
});

function shippedOf(rows: readonly { id: string; config: Record<string, unknown> }[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-fold-probe-'));
  chmodSync(dir, 0o700);
  temporary.push(dir);
  const path = join(dir, 'cordis.yml');
  const text = rows
    .map(
      (row) => `- id: ${row.id}\n  name: '${SPECIFIER}'\n  config: ${JSON.stringify(row.config)}\n`,
    )
    .join('');
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

describe('折疊：十二格在兩條路徑上的結局', () => {
  it('走樹：thread 來源讀得到同一列剛提供的服務（授權表自己帶）', async () => {
    const shipped = shippedOf([
      { id: 'probe', config: { provide: true, read: true, sink: 'tree' } },
    ]);
    const tree = new PluginTree({ threadServiceGrants: new Map([[SPECIFIER, ['goals']]]) });
    trees.push(tree);
    const loaded = await loadPluginConfig({ shipped, overlays: [], warn: () => {} }, { tree });
    expect(loaded.dropped).toEqual([]);
    const result = await loadPlugins(loaded.plugins);
    await result.dispose();
    const seen = (
      (globalThis as Record<string, unknown>)['__foldProbe'] as Record<string, unknown[]>
    )['tree'];
    expect(seen).toHaveLength(1);
    expect(typeof (seen?.[0] as { serviceFor?: unknown } | undefined)?.serviceFor).toBe('function');
  }, 60000);

  it('沒有樹：兩列登記同一個投影 key，組 thread 時撞上 thread 註冊表的重複拒絕', async () => {
    const shipped = shippedOf([
      { id: 'a', config: { projection: 'shared-key' } },
      { id: 'b', config: { projection: 'shared-key' } },
    ]);
    const loaded = await loadPluginConfig({ shipped, overlays: [], warn: () => {} });
    expect(loaded.dropped).toEqual([]);
    const error = await loadPlugins(loaded.plugins).catch((reason: unknown) => reason);
    expect(String(error)).toMatch(
      /b \(fold-probe\) 的 apply 失敗.*投影 "shared-key" 已經註冊過了/su,
    );
  }, 60000);

  it('有樹：同樣兩列共用同一個 key，只交給第一列，組 thread 不撞', async () => {
    const shipped = shippedOf([
      { id: 'a', config: { projection: 'shared-key' } },
      { id: 'b', config: { projection: 'shared-key' } },
    ]);
    const tree = new PluginTree();
    trees.push(tree);
    const loaded = await loadPluginConfig({ shipped, overlays: [], warn: () => {} }, { tree });
    expect(loaded.dropped).toEqual([]);
    const result = await loadPlugins(loaded.plugins);
    await result.dispose();
  }, 60000);
});
