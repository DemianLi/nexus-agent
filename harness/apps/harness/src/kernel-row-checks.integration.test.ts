/**
 * 清單上 v2 的列送進真的組合行程：插件寫的版本範圍綁得上該綁的版本；內核會拒收的列在 TS 這一側就掉，旁邊健康的列照常，
 * 試掛（`plugin-trial.ts`）說的是同一句話。
 *
 * 內核收到讀不懂的列會退回整份，所以每一例都放一列健康的在旁邊：它掛著，才證明壞的那一列沒有送進去。
 */

import { chmodSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { PairClient } from '@nexus/host-bridge';
import { HOOKS } from '@nexus/sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { BIN, Composition } from './kernel-composition-testkit.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { createLeafRoot } from './leaf-root.js';
import { defaultSources, loadPluginConfig } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { createCordisRoot } from './cordis-root.js';
import { trialMount } from './plugin-trial.js';
import { auditStartupEntries } from './startup-audit.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** 每顆測試插件 `apply` 時記下它拿到的 handle 名；鍵是插件 id。 */
const SEEN = Symbol.for('nexus.test.kernel-row-checks');
const seen = ((globalThis as Record<symbol, unknown>)[SEEN] ??= new Map()) as Map<string, string[]>;

/** 暫存目錄裡的插件 import 不到 `@nexus/sdk`，hook 的宣告經這裡交給它。 */
(globalThis as Record<symbol, unknown>)[Symbol.for('nexus.test.kernel-row-checks.hook')] =
  HOOKS['thread:tools/execute'];

interface PluginSource {
  readonly id: string;
  readonly provides?: readonly { readonly token: string; readonly version: string }[];
  readonly consumes?: readonly object[];
  /** 宣告會攔工具呼叫（`thread:tools/execute`）。 */
  readonly restricts?: true;
  /** 清單上這一列的 `config`，YAML 流式寫法。鍵只收 `value`，值什麼都收。 */
  readonly config?: string;
}

const sourceOf = ({ id, provides = [], consumes = [], restricts }: PluginSource): string => `
import { z } from 'zod';
export const manifest = {
  id: ${JSON.stringify(id)}, version: '1.0.0', owner: 't', contract: 'v2',
  provides: ${JSON.stringify(provides)}, consumes: ${JSON.stringify(consumes)},
  config: z.strictObject({ value: z.any().optional() }), reload: { code: 'restart', config: 'next-thread' }, capabilities: [],
  ${restricts === true ? "hooks: { 'thread:tools/execute': globalThis[Symbol.for('nexus.test.kernel-row-checks.hook')] }," : ''}
};
export function apply(handles) {
  globalThis[Symbol.for('nexus.test.kernel-row-checks')].set(${JSON.stringify(id)}, Object.keys(handles));
  return Object.fromEntries(manifest.provides.map(({ token }) => [token, {}]));
}
`;

const patchOf = (shipped: string): string => join(dirname(shipped), 'patch.yml');

/** 一份清單檔：每顆插件一列，列 id 預設是插件 id。旁邊的 `patch.yml` 把同樣的列插進出貨清單，給試掛用。 */
function listOf(plugins: readonly (PluginSource & { readonly row?: string })[]): string {
  const dir = temps.tempDir('nexus-kernel-row-checks-', { mode: 0o700 });
  const rows = plugins.map((plugin, index) => {
    const module = join(dir, `plugin-${String(index)}.mjs`);
    writeFileSync(module, sourceOf(plugin), { mode: 0o600 });
    const config = plugin.config === undefined ? '' : `  config: ${plugin.config}\n`;
    return `- id: ${JSON.stringify(plugin.row ?? plugin.id)}\n  name: ${JSON.stringify(pathToFileURL(module).href)}\n${config}`;
  });
  const shipped = join(dir, 'cordis.yml');
  writeFileSync(shipped, rows.join(''), { mode: 0o600 });
  chmodSync(shipped, 0o600);
  const inserted = rows.join('').trimEnd().replace(/^/gmu, '    ');
  writeFileSync(patchOf(shipped), `- insert:\n${inserted}\n`, { mode: 0o600 });
  return shipped;
}

/** 真的組合行程加真的葉子薄層，讀一次清單。 */
async function mount(shipped: string): Promise<LoadedPluginConfig> {
  seen.clear();
  const composition = await Composition.start(kernelTreeDocument());
  closers.push(() => composition.stop());
  const root = createLeafRoot();
  closers.push(() => root.dispose());
  const holder: { client?: PairClient } = {};
  const leaf = createKernelLeaf(
    root.tree,
    async (body) => {
      await holder.client?.call('report', { ...body });
    },
    async (rows, host) => holder.client?.call('tree', { rows: rows as never, host: host as never }),
    () => undefined,
  );
  const client = await PairClient.connect({
    socketPath: composition.pairSocket,
    startupDeadlineMs: 20_000,
    register: { tools: [], hooks: [] },
    methods: leaf.methods(),
  });
  holder.client = client;
  closers.push(async () => client.close());
  return loadPluginConfig({ shipped, overlays: [], warn: () => undefined }, { tree: root.tree });
}

const droppedOf = (loaded: LoadedPluginConfig) =>
  loaded.dropped.map(({ id, stage, message }) => ({ id, stage, message }));

/** `depth` 層陣列的 YAML。 */
const nested = (depth: number): string => '['.repeat(depth) + ']'.repeat(depth);

/** 旁邊健康的列；試掛的樹也有 `tools`。 */
const HEALTHY: PluginSource = { id: 'healthy', consumes: [{ token: 'tools', range: '^2.0.0' }] };

describe.skipIf(BIN === undefined)(
  '清單上 v2 的列送進真的組合行程（#4698）',
  { timeout: 60_000 },
  () => {
    it('一列寫 1.x、旁邊一列健康的：兩列都掛上', async () => {
      const loaded = await mount(
        listOf([
          { id: 'clock', provides: [{ token: 'clock', version: '1.4.0' }] },
          { id: 'wild', consumes: [{ token: 'clock', range: '1.x' }] },
          HEALTHY,
        ]),
      );
      expect(droppedOf(loaded)).toEqual([]);
      expect(seen.get('wild')).toContain('clock');
      expect(seen.get('healthy')).toContain('tools');
    });

    // 選配依賴綁不到也照掛，所以一次掛上就看得到每一種寫法綁不綁。
    it.each([
      ['1.2.0', ['1.x', '^1.0.0 || ^2.0.0', '1.2 - 2.0', '*', '']],
      ['1.4.9', ['1.x', '^1.0.0 || ^2.0.0', '>=1.2.3 <1.5.0', '1.2 - 2.0', '*', '']],
      ['1.5.0', ['1.x', '^1.0.0 || ^2.0.0', '1.2 - 2.0', '*', '']],
      ['2.0.7', ['^1.0.0 || ^2.0.0', '1.2 - 2.0', '*', '']],
      ['2.1.0', ['^1.0.0 || ^2.0.0', '*', '']],
      ['3.0.0', ['*', '']],
    ])('提供者是 %s：綁得上的正好是 %j', async (version, expected) => {
      const ranges = ['1.x', '^1.0.0 || ^2.0.0', '>=1.2.3 <1.5.0', '1.2 - 2.0', '*', '', '<0.0.0'];
      const loaded = await mount(
        listOf([
          { id: 'clock', provides: [{ token: 'clock', version }] },
          ...ranges.map((range, index) => ({
            id: `reader-${String(index)}`,
            consumes: [{ token: 'clock', range, optional: true }],
          })),
        ]),
      );
      expect(droppedOf(loaded)).toEqual([]);
      const bound = ranges.filter((_, index) =>
        seen.get(`reader-${String(index)}`)!.includes('clock'),
      );
      expect(bound).toEqual(expected);
    });

    const provide = { token: 'x', version: '1.0.0' };
    const consume = { token: 'x', range: '^1.0.0', optional: true };
    it.each<
      [string, Partial<PluginSource> & { readonly row?: string }, 'module' | 'apply', string]
    >([
      [
        '範圍讀不懂',
        { consumes: [{ ...consume, range: 'latest' }] },
        'module',
        'consumes.0.range：',
      ],
      [
        '要的服務名是空的',
        { consumes: [{ ...consume, token: '' }] },
        'module',
        'consumes.0.token：',
      ],
      [
        'provider 不是 host',
        { consumes: [{ ...consume, provider: 'plugin' }] },
        'module',
        'consumes.0.provider：',
      ],
      [
        '要宿主沒有的服務',
        { consumes: [{ ...consume, provider: 'host' }] },
        'apply',
        'consumes.0.token：',
      ],
      [
        '同一個服務要了兩次',
        { consumes: [consume, { ...consume, optional: false }] },
        'module',
        'consumes.1.token：',
      ],
      [
        '提供的服務名是空的',
        { provides: [{ ...provide, token: '' }] },
        'module',
        'provides.0.token：',
      ],
      [
        '提供的版本是預發',
        { provides: [{ ...provide, version: '1.0.0-beta' }] },
        'module',
        'provides.0.version：',
      ],
      [
        '提供的版本帶 v',
        { provides: [{ ...provide, version: 'v1.0.0' }] },
        'module',
        'provides.0.version：',
      ],
      [
        '提供宿主已有的服務',
        { provides: [{ ...provide, token: 'memory' }] },
        'apply',
        'provides.0.token：',
      ],
      ['同一個服務提供兩次', { provides: [provide, provide] }, 'module', 'provides.1.token：'],
      ['列 id 用了宿主服務的前綴', { row: 'host:x' }, 'apply', '列 id 不能以 host: 開頭'],
      ['設定疊了 28 層', { config: `{ value: ${nested(28)} }` }, 'apply', 'config.value.0.0.'],
      [
        '設定有無限大',
        { config: '{ value: [1, { limit: .inf }] }' },
        'apply',
        'config.value.1.limit：',
      ],
      ['設定的字串有落單的代理對', { config: '{ value: "\\uD800" }' }, 'apply', 'config.value：'],
      [
        '設定的鍵有落單的代理對',
        { config: '{ value: { "\\uD800": 1 } }' },
        'apply',
        'config.value：',
      ],
      [
        '設定比一框還大',
        { config: `{ value: "${'x'.repeat(1024 * 1024)}" }` },
        'apply',
        'config：',
      ],
      ['列 id 有落單的代理對', { row: 'bad\ud800' }, 'apply', 'id：'],
      [
        '提供的服務名有落單的代理對',
        { provides: [{ ...provide, token: '\ud800' }] },
        'apply',
        'provides.0.token：',
      ],
      [
        '要的服務名有落單的代理對',
        { consumes: [{ ...consume, token: '\ud800' }] },
        'apply',
        'consumes.0.token：',
      ],
    ])('%s：只掉那一列、指名欄位，健康的列照常；試掛說的一樣', async (_what, bad, stage, field) => {
      const shipped = listOf([{ id: 'bad', ...bad }, HEALTHY]);
      const dropped = droppedOf(await mount(shipped));
      const id = bad.row ?? 'bad';
      expect(dropped).toEqual([{ id, stage, message: expect.stringContaining(field) }]);
      expect(dropped[0]?.message).toContain(id);
      expect([...seen.keys()]).toEqual(['healthy']);
      expect(seen.get('healthy')).toContain('tools');

      const env = { [HARNESS_HOME_ENV]: temps.tempDir('nexus-kernel-row-checks-home-') };
      const trial = await trialMount(
        defaultSources({ serve: true, env, patches: [patchOf(shipped)], warn: () => undefined }),
        { env, cwd: process.cwd() },
      );
      expect(trial).toMatchObject([{ ...dropped[0], pending: false }]);
    });

    it('設定疊了 27 層還送得過：照常掛上，試掛也沒有掉的列', async () => {
      const shipped = listOf([{ id: 'deep', config: `{ value: ${nested(27)} }` }, HEALTHY]);
      expect(droppedOf(await mount(shipped))).toEqual([]);
      expect([...seen.keys()].sort()).toEqual(['deep', 'healthy']);
      const env = { [HARNESS_HOME_ENV]: temps.tempDir('nexus-kernel-row-checks-home-') };
      expect(
        await trialMount(
          defaultSources({ serve: true, env, patches: [patchOf(shipped)], warn: () => undefined }),
          { env, cwd: process.cwd() },
        ),
      ).toEqual([]);
    });

    it.each([
      ['疊太深', `{ value: ${nested(28)} }`],
      ['無限大', '{ value: .inf }'],
      ['落單的代理對', '{ value: "\\uD800" }'],
    ])(
      '會攔工具的列設定送不進內核（%s）：組合模式的對話不開，serve 照樣起來',
      async (_what, config) => {
        const gate = await mount(listOf([{ id: 'gate', config, restricts: true }, HEALTHY]));
        expect(gate.dropped.map(({ id }) => id)).toEqual(['gate']);
        expect(() => auditStartupEntries(gate, { live: false })).toThrow('config.value');
        expect(() => auditStartupEntries(gate, { live: false, serveStartup: true })).not.toThrow();

        const plain = await mount(listOf([{ id: 'plain', config }, HEALTHY]));
        expect(plain.dropped.map(({ id }) => id)).toEqual(['plain']);
        expect(() => auditStartupEntries(plain, { live: false })).not.toThrow();
      },
    );

    describe.each(['組合模式', 'single'])('會攔工具的列裝不上，%s', (mode) => {
      const load = async (shipped: string): Promise<LoadedPluginConfig> => {
        if (mode === '組合模式') return mount(shipped);
        const root = createCordisRoot();
        closers.push(() => root.dispose());
        return loadPluginConfig(
          { shipped, overlays: [], warn: () => undefined },
          { tree: root.tree },
        );
      };
      const open = (loaded: LoadedPluginConfig) => () =>
        auditStartupEntries(loaded, { live: false });

      const needs = (token: string) => [{ token, range: '^1.0.0' }];
      const gives = (token: string, version = '1.0.0') => [{ token, version }];
      it.each<[string, readonly PluginSource[], string]>([
        ['提供者宣告寫錯', [{ id: 'p', provides: gives('x', '1.0.0-beta') }], 'x'],
        ['清單上沒有提供者', [], 'x'],
        [
          '隔一層的提供者宣告寫錯',
          [
            { id: 'p', provides: gives('x', '1.0.0-beta') },
            { id: 'm', consumes: needs('x'), provides: gives('y') },
          ],
          'y',
        ],
      ])('自己沒寫錯，%s：對話不開；不攔工具的照開', async (_what, upstream, token) => {
        const reader = { consumes: needs(token) };
        const gate = await load(listOf([...upstream, { id: 'gate', ...reader, restricts: true }]));
        expect(gate.dropped.map(({ id }) => id)).toContain('gate');
        expect(open(gate)).toThrow('gate');
        expect(() => auditStartupEntries(gate, { live: false, serveStartup: true })).not.toThrow();

        const plain = await load(listOf([...upstream, { id: 'plain', ...reader }, HEALTHY]));
        expect(plain.dropped.map(({ id }) => id)).toContain('plain');
        // 組合模式下新加的列缺必要依賴，內核退回整份。
        if (mode === 'single') expect(plain.dropped.map(({ id }) => id)).not.toContain('healthy');
        expect(open(plain)).not.toThrow();
      });

      it.each<[string, Partial<PluginSource>, string]>([
        [
          '提供的版本是預發',
          { provides: [{ ...provide, version: '1.0.0-beta' }] },
          'provides.0.version：',
        ],
        ['同一個服務提供兩次', { provides: [provide, provide] }, 'provides.1.token：'],
        ['範圍讀不懂', { consumes: [{ ...consume, range: 'latest' }] }, 'consumes.0.range：'],
        [
          '要宿主沒有的服務',
          { consumes: [{ token: 'x', range: '^1.0.0', provider: 'host' }] },
          'consumes.0.token：',
        ],
      ])('%s：對話不開，serve 照樣起來；沒宣告攔工具的只掉那一列', async (_what, bad, field) => {
        const gate = await load(listOf([{ id: 'gate', ...bad, restricts: true }, HEALTHY]));
        expect(gate.dropped.map(({ id }) => id)).toEqual(['gate']);
        expect(gate.dropped[0]?.message).toContain('gate');
        expect(gate.dropped[0]?.message).toContain(field);
        expect(open(gate)).toThrow(field);
        expect(() => auditStartupEntries(gate, { live: false, serveStartup: true })).not.toThrow();

        const plain = await load(listOf([{ id: 'plain', ...bad }, HEALTHY]));
        expect(plain.dropped.map(({ id }) => id)).toEqual(['plain']);
        expect(open(plain)).not.toThrow();
      });
    });
  },
);
