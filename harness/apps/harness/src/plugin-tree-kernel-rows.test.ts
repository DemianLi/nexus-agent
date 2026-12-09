import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import type { KernelRow } from './kernel-tree.js';
import { createShoutTool, V2_FIXTURE_ID, V2_FIXTURE_TOOL } from './kernel-v2.fixture.js';
import { loadPluginConfig } from './plugin-config.js';
import type { KernelSink } from './leaf-tree.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const roots: (CordisRoot | LeafRoot)[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose().catch(() => undefined);
});

const V2_MODULE = import.meta.resolve('./kernel-v2.fixture.ts');

class Sink implements KernelSink {
  readonly commits: (readonly KernelRow[])[] = [];
  reject: string | undefined;

  commit(rows: readonly KernelRow[]): Promise<void> {
    this.commits.push(rows);
    return this.reject === undefined ? Promise.resolve() : Promise.reject(new Error(this.reject));
  }
}

interface Options {
  readonly kernel?: boolean;
  readonly row?: string;
}

function fixture(options: Options = {}): {
  root: LeafRoot;
  sink: Sink;
  load: () => ReturnType<typeof loadPluginConfig>;
} {
  const dir = temps.tempDir('nexus-kernel-rows-', { mode: 0o700 });
  const shipped = join(dir, 'cordis.yml');
  writeFileSync(shipped, options.row ?? `- id: ${V2_FIXTURE_ID}\n  name: '${V2_MODULE}'\n`, {
    mode: 0o600,
  });
  chmodSync(shipped, 0o600);
  const root = createLeafRoot();
  roots.push(root);
  const sink = new Sink();
  root.tree.bindKernelSink(sink);
  return {
    root,
    sink,
    load: () =>
      loadPluginConfig({ shipped, overlays: [], warn: () => undefined }, { tree: root.tree }),
  };
}

describe('核心掛在葉子上的列（依清單上的 contract 欄）', () => {
  it('v2 的列整份送進內核，不進 Loader；設定照清單，不是 {}', async () => {
    const { sink, load } = fixture({
      row: `- id: ${V2_FIXTURE_ID}\n  name: '${V2_MODULE}'\n  config:\n    suffix: '？'\n`,
    });
    await load();
    expect(sink.commits).toHaveLength(1);
    expect(sink.commits[0]).toEqual([
      {
        manifest: { name: V2_FIXTURE_ID, inject: [{ service: 'tools', range: '^2.0.0' }] },
        config: { suffix: '？' },
      },
    ]);
  }, 60000);

  it('system-prompt 是 v2 的列：送進內核，葉子還沒回報時跟其他 v2 的列一樣停著', async () => {
    const { sink, load } = fixture({
      row: `- id: system-prompt\n  name: '${import.meta.resolve('@nexus/plugin-system-prompt')}'\n`,
    });
    const result = await load();
    expect(result.dropped).toEqual([]);
    expect(sink.commits.at(-1)?.map((row) => row.manifest.name)).toEqual(['system-prompt']);
    expect(result.plugins[0]?.disabled).toBe(true);
  }, 60000);

  it('葉子還沒回報：那一列靜靜地停著，不算掉了', async () => {
    const { root, load } = fixture();
    const result = await load();
    expect(result.dropped).toEqual([]);
    expect(result.plugins.map((plugin) => plugin.id)).toEqual([V2_FIXTURE_ID]);
    expect(result.plugins[0]?.disabled).toBe(true);
    expect(root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([]);
  }, 60000);

  it('內核拒了這一份：原因進 dropped，停在 apply', async () => {
    const { sink, load } = fixture();
    sink.reject = '候選沒能穩定成 ACTIVE：v2-fixture：照設定拒絕掛上';
    const result = await load();
    expect(result.dropped.map((row) => row.id)).toEqual([V2_FIXTURE_ID]);
    expect(result.dropped[0]?.stage).toBe('apply');
    expect(result.dropped[0]?.message).toBe(sink.reject);
  }, 60000);

  it('出口還沒接上：說清楚，不靜靜地吞掉', async () => {
    const dir = temps.tempDir('nexus-kernel-rows-');
    const bare = createLeafRoot();
    roots.push(bare);
    const shipped = join(dir, 'cordis.yml');
    writeFileSync(shipped, `- id: ${V2_FIXTURE_ID}\n  name: '${V2_MODULE}'\n`, { mode: 0o600 });
    chmodSync(shipped, 0o600);
    const result = await loadPluginConfig(
      { shipped, overlays: [], warn: () => undefined },
      { tree: bare.tree },
    );
    expect(result.dropped[0]?.message).toContain('出口還沒接上');
  }, 60000);

  it('v2 的列 id 不等於插件 id：照樣送進內核，內核裡的名字是列 id（#3891）', async () => {
    const { sink, load } = fixture({ row: `- id: 別名\n  name: '${V2_MODULE}'\n` });
    const result = await load();
    expect(result.dropped).toEqual([]);
    expect(sink.commits.at(-1)?.map((row) => row.manifest.name)).toEqual(['別名']);
  }, 60000);

  it('停用的 v2 列不送；之前送過的，下一份清單就是空的（內核把它收掉）', async () => {
    const dir = temps.tempDir('nexus-kernel-rows-', { mode: 0o700 });
    const shipped = join(dir, 'cordis.yml');
    writeFileSync(shipped, `- id: ${V2_FIXTURE_ID}\n  name: '${V2_MODULE}'\n`, { mode: 0o600 });
    chmodSync(shipped, 0o600);
    const root = createLeafRoot();
    roots.push(root);
    const sink = new Sink();
    root.tree.bindKernelSink(sink);
    await loadPluginConfig({ shipped, overlays: [], warn: () => undefined }, { tree: root.tree });
    writeFileSync(shipped, `- id: ${V2_FIXTURE_ID}\n  name: '${V2_MODULE}'\n  disabled: true\n`, {
      mode: 0o600,
    });
    await loadPluginConfig({ shipped, overlays: [], warn: () => undefined }, { tree: root.tree });
    expect(sink.commits.map((rows) => rows.length)).toEqual([1, 0]);
  }, 60000);

  it('single 模式（Cordis 樹）：清單上的 v2 列經轉接層掛上 Loader，沒有被掉', async () => {
    const dir = temps.tempDir('nexus-kernel-rows-', { mode: 0o700 });
    const shipped = join(dir, 'cordis.yml');
    writeFileSync(shipped, `- id: ${V2_FIXTURE_ID}\n  name: '${V2_MODULE}'\n`, { mode: 0o600 });
    chmodSync(shipped, 0o600);
    const root = createCordisRoot();
    roots.push(root);
    const result = await loadPluginConfig(
      { shipped, overlays: [], warn: () => undefined },
      { tree: root.tree },
    );
    expect(result.dropped).toEqual([]);
    const context = await root.tree.context();
    const fiber = context.loader.resolve(`include:${V2_FIXTURE_ID}`).fiber?.ctx.fiber;
    expect(fiber?.state).toBe(2);
  }, 60000);

  it('葉子報 apply 失敗：那一列掉在 apply，帶葉子回報的錯；之後掛好才翻回來', async () => {
    const { root, load } = fixture();
    await load();
    root.tree.failKernelRow(V2_FIXTURE_ID, '設定不對');
    const failed = await load();
    expect(failed.dropped[0]?.message).toBe('設定不對');
    root.tree.markKernelRow(V2_FIXTURE_ID, 0, true);
    expect((await load()).dropped).toEqual([]);
  }, 60000);

  it('先掛後卸：舊 key 收掉時新 key 還起著，那一列仍是起來的', async () => {
    const { root, load } = fixture();
    await load();
    root.tree.adoptKernelTool(V2_FIXTURE_ID, createShoutTool('！'));
    root.tree.markKernelRow(V2_FIXTURE_ID, 0, true);
    root.tree.markKernelRow(V2_FIXTURE_ID, 1, true);
    root.tree.markKernelRow(V2_FIXTURE_ID, 0, false);
    const result = await load();
    expect(result.dropped).toEqual([]);
    expect(result.plugins[0]?.disabled).not.toBe(true);
    expect(root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([V2_FIXTURE_TOOL]);
  }, 60000);

  it('收掉：工具撤回、標記翻回，下一次推樹那一列又停著', async () => {
    const { root, load } = fixture();
    await load();
    const release = root.tree.adoptKernelTool(V2_FIXTURE_ID, createShoutTool('！'));
    root.tree.markKernelRow(V2_FIXTURE_ID, 0, true);
    await load();
    release();
    root.tree.markKernelRow(V2_FIXTURE_ID, 0, false);
    const result = await load();
    expect(root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([]);
    expect(result.plugins[0]?.disabled).toBe(true);
  }, 60000);

  it('同名的工具已經有人登記就拋，不蓋掉', async () => {
    const { root, load } = fixture();
    await load();
    root.tree.adoptKernelTool(V2_FIXTURE_ID, createShoutTool('！'));
    expect(() => root.tree.adoptKernelTool(V2_FIXTURE_ID, createShoutTool('？'))).toThrow('已經由');
  }, 60000);
});
