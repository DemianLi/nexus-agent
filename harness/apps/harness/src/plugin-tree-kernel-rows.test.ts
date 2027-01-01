import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { HOOKS } from '@nexus/sdk';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import type { KernelRow } from './kernel-tree.js';
import { createShoutTool, V2_FIXTURE_ID } from './kernel-v2.fixture.js';
import { loadPluginConfig } from './plugin-config.js';
import type { KernelRowOutcome, KernelSink } from './leaf-tree.js';
import { serviceRowsPatch } from './service-rows.fixture.js';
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
  /** 沒給就是送進來的每一列都掛好了。 */
  outcomes: ReadonlyMap<string, KernelRowOutcome> | undefined;

  commit(rows: readonly KernelRow[]): Promise<ReadonlyMap<string, KernelRowOutcome>> {
    this.commits.push(rows);
    return this.reject === undefined
      ? Promise.resolve(
          this.outcomes ?? new Map(rows.map((row) => [row.manifest.name, { kind: 'active' }])),
        )
      : Promise.reject(new Error(this.reject));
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
        manifest: {
          name: V2_FIXTURE_ID,
          inject: [
            {
              service: 'tools',
              range: '^2.0.0',
              intervals: [
                [
                  [2, 0, 0],
                  [3, 0, 0],
                ],
              ],
            },
          ],
        },
        config: { suffix: '？' },
      },
    ]);
  }, 60000);

  it('system-prompt 是 v2 的列：跟其他 v2 的列一樣送進內核', async () => {
    const { sink, load } = fixture({
      row: `- id: system-prompt\n  name: '${import.meta.resolve('@nexus/plugin-system-prompt')}'\n`,
    });
    sink.outcomes = new Map();
    await load();
    expect(sink.commits.at(-1)?.map((row) => row.manifest.name)).toEqual(['system-prompt']);
  }, 60000);

  it('沒有交回那一列的結果：算掉了、講明，不靜靜地停著', async () => {
    const { root, sink, load } = fixture();
    sink.outcomes = new Map();
    const result = await load();
    expect(result.dropped.map((row) => row.id)).toEqual([V2_FIXTURE_ID]);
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

  it('那一列沒掛好：掉在葉子交回的那一步、帶原因；下一次交回掛好了才翻回來', async () => {
    const { sink, load } = fixture();
    sink.outcomes = new Map([
      [V2_FIXTURE_ID, { kind: 'dropped', stage: 'requires', message: '缺服務 greeter' }],
    ]);
    const failed = await load();
    expect(failed.dropped[0]).toMatchObject({ stage: 'requires', message: '缺服務 greeter' });
    expect(failed.plugins[0]?.disabled).toBe(true);
    sink.outcomes = new Map([[V2_FIXTURE_ID, { kind: 'active' }]]);
    expect((await load()).dropped).toEqual([]);
  }, 60000);

  it('同名的工具已經有人登記就拋，不蓋掉', async () => {
    const { root, load } = fixture();
    await load();
    root.tree.adoptKernelTool(V2_FIXTURE_ID, createShoutTool('！'));
    expect(() => root.tree.adoptKernelTool(V2_FIXTURE_ID, createShoutTool('？'))).toThrow('已經由');
  }, 60000);
});

describe('掉了的列擋不擋對話，看它宣告的接法（#4401）', () => {
  const GUARD = import.meta.resolve('./kernel-reload-guard.fixture.ts');
  it.each<[string, string, string, boolean]>([
    ['擋得住工具', 'reload-guard', GUARD, true],
    ['不擋工具', V2_FIXTURE_ID, V2_MODULE, false],
  ])(
    '%s的列：內核沒掛起來、掛起來後宿主嫌服務版本，都一樣',
    async (_what, id, module, fatal) => {
      const row = `- id: ${id}\n  name: '${module}'\n  config: ${fatal ? "{ label: 'x' }" : '{}'}\n`;
      const refused = fixture({ row });
      refused.sink.outcomes = new Map([
        [id, { kind: 'dropped', stage: 'apply', message: '裝不上' }],
      ]);
      const mismatched = fixture({ row });
      mismatched.root.tree.adoptKernelService(id, 'messageFeedback', '99.0.0', {});
      for (const [one, stage] of [
        [refused, 'apply'],
        [mismatched, 'requires'],
      ] as const) {
        const { dropped } = await one.load();
        expect(dropped).toMatchObject([{ id, stage }]);
        expect(dropped[0]?.fatal === true, stage).toBe(fatal);
      }
    },
    60000,
  );

  /** 一列宣告了這幾種接法的插件，組合模式與 `single` 各讀一次清單，回它組 thread 時掉了能不能少。 */
  async function fatalWith(hooks: readonly string[]): Promise<readonly boolean[]> {
    const dir = temps.tempDir('nexus-kernel-rows-', { mode: 0o700 });
    const module = join(dir, 'hooked.mjs');
    writeFileSync(
      module,
      `import { z } from ${JSON.stringify(import.meta.resolve('zod'))};
const config = z.strictObject({});
export const manifest = {
  id: 'hooked', version: '1.0.0', owner: 't', contract: 'v2', provides: [], consumes: [], config,
  reload: { code: 'restart', config: 'next-thread' }, capabilities: [],
  hooks: ${JSON.stringify(Object.fromEntries(hooks.map((hook) => [hook, {}])))},
};
for (const hook of Object.keys(manifest.hooks)) manifest.hooks[hook] = { input: config, output: config };
export const apply = () => {};
`,
      { mode: 0o600 },
    );
    const row = `- id: hooked\n  name: '${module}'\n`;
    const { load: leaf } = fixture({ row });
    const shipped = join(dir, 'cordis.yml');
    writeFileSync(shipped, row, { mode: 0o600 });
    const single = createCordisRoot();
    roots.push(single);
    const lists = [
      await leaf(),
      await loadPluginConfig({ shipped, overlays: [], warn: () => {} }, { tree: single.tree }),
    ];
    return lists.map((list) => {
      expect(list.dropped).toEqual([]);
      return [...list.rows.values()].some((listed) => listed.fatal === true);
    });
  }

  const RESTRICTING = [
    'tools:gate',
    'thread:gate',
    'tools:gateRules',
    'thread:admit',
    'thread:tools/execute',
    'tools/pre-execute',
    'tools/execute',
  ];

  it.each(RESTRICTING)('宣告 %s 的列：組 thread 時也不能掉，兩種模式都一樣', async (hook) => {
    expect(await fatalWith([hook])).toEqual([true, true]);
  });

  it('其他接法、什麼都沒宣告：組 thread 時掉了照開', async () => {
    const others = Object.keys(HOOKS).filter((hook) => !RESTRICTING.includes(hook));
    expect(await fatalWith(others)).toEqual([false, false]);
    expect(await fatalWith([])).toEqual([false, false]);
  });

  it('送進內核之前就拒收的標成 refused；在等服務的帶著缺哪幾個，選配的不算', async () => {
    const dir = temps.tempDir('nexus-kernel-rows-', { mode: 0o700 });
    const insert = serviceRowsPatch(dir, [
      { id: 'row-a', provides: ['memory', 'x.svc'] },
      { id: 'row-b', needs: ['x.svc', 'y.svc', { token: 'z.svc', optional: true }] },
      { id: 'row-c', needs: ['x.svc'] },
      { id: 'row-d', needs: ['svc', 'svc.x'] },
      { id: 'row-e', needs: ['store', 'my.store'] },
    ]);
    const { sink, load } = fixture({
      row: insert.replace(/^- insert:\n/u, '').replace(/^ {4}/gmu, ''),
    });
    sink.outcomes = new Map([
      ['row-b', { kind: 'dropped', stage: 'requires', message: '缺服務 x.svc、y.svc' }],
      ['row-c', { kind: 'dropped', stage: 'apply', message: '缺服務 x.svc' }],
      ['row-d', { kind: 'dropped', stage: 'requires', message: '缺服務 svc.x' }],
      ['row-e', { kind: 'dropped', stage: 'requires', message: '缺服務 my.store' }],
    ]);
    const { dropped } = await load();
    expect(dropped).toMatchObject([
      { id: 'row-a', stage: 'apply', refused: true },
      { id: 'row-b', stage: 'requires', missing: ['x.svc', 'y.svc'] },
      { id: 'row-c', stage: 'apply' },
      { id: 'row-d', stage: 'requires', missing: ['svc.x'] },
      { id: 'row-e', stage: 'requires', missing: ['my.store'] },
    ]);
    expect(dropped[2]).not.toHaveProperty('missing');
    expect(dropped[2]).not.toHaveProperty('refused');
  });
});
