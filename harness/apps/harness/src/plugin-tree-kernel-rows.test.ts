import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createEchoTool } from '@nexus/plugin-echo';
import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { loadPluginConfig } from './plugin-config.js';

const temporary: string[] = [];
const roots: CordisRoot[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose().catch(() => undefined);
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ECHO_MODULE = import.meta.resolve('@nexus/plugin-echo');

function fixture(): { root: CordisRoot; load: () => ReturnType<typeof loadPluginConfig> } {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-kernel-rows-'));
  temporary.push(dir);
  chmodSync(dir, 0o700);
  const shipped = join(dir, 'cordis.yml');
  writeFileSync(shipped, `- id: echo\n  name: '${ECHO_MODULE}'\n`, { mode: 0o600 });
  chmodSync(shipped, 0o600);
  const root = createCordisRoot();
  roots.push(root);
  root.tree.hostKernelRows(['echo']);
  return {
    root,
    load: () =>
      loadPluginConfig({ shipped, overlays: [], warn: () => undefined }, { tree: root.tree }),
  };
}

describe('核心掛在葉子上的列', () => {
  it('葉子還沒回報：那一列靜靜地停著，不算掉了，Cordis 沒替它掛任何東西', async () => {
    const { root, load } = fixture();
    const result = await load();
    expect(result.dropped).toEqual([]);
    expect(result.plugins.map((plugin) => plugin.id)).toEqual(['echo']);
    expect(result.plugins[0]?.disabled).toBe(true);
    expect(root.tree.kernelTools('echo')).toEqual([]);
  }, 60000);

  it('葉子報 apply 失敗：那一列掉在 apply，帶葉子回報的錯；之後掛好才翻回來', async () => {
    const { root, load } = fixture();
    await load();
    root.tree.failKernelRow('echo', '設定不對');
    const failed = await load();
    expect(failed.dropped.map((row) => row.id)).toEqual(['echo']);
    expect(failed.dropped[0]?.stage).toBe('apply');
    expect(failed.dropped[0]?.message).toBe('設定不對');
    root.tree.markKernelRow('echo', true);
    expect((await load()).dropped).toEqual([]);
  }, 60000);

  it('葉子回報掛好、工具登記進來：那一列起來', async () => {
    const { root, load } = fixture();
    await load();
    root.tree.adoptKernelTool('echo', createEchoTool(''));
    root.tree.markKernelRow('echo', true);
    const result = await load();
    expect(result.dropped).toEqual([]);
    expect(result.plugins.map((plugin) => plugin.id)).toEqual(['echo']);
    expect(root.tree.kernelTools('echo')).toEqual(['echo']);
  }, 60000);

  it('收掉：工具撤回、標記翻回，下一次推樹那一列又停著', async () => {
    const { root, load } = fixture();
    await load();
    const release = root.tree.adoptKernelTool('echo', createEchoTool(''));
    root.tree.markKernelRow('echo', true);
    await load();
    release();
    root.tree.markKernelRow('echo', false);
    const result = await load();
    expect(root.tree.kernelTools('echo')).toEqual([]);
    expect(result.dropped).toEqual([]);
    expect(result.plugins[0]?.disabled).toBe(true);
  }, 60000);

  it('同名的工具已經有人登記就拋，不蓋掉；不是核心掛的列不收', async () => {
    const { root, load } = fixture();
    await load();
    root.tree.adoptKernelTool('echo', createEchoTool(''));
    expect(() => root.tree.adoptKernelTool('echo', createEchoTool(''))).toThrow('已經由');
    expect(() => root.tree.adoptKernelTool('別的列', createEchoTool(''))).toThrow('不是核心掛的列');
  }, 60000);
});
