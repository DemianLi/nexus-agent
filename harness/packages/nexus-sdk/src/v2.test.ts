import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import { v2WidgetManifest, v2WidgetPlugin } from './fixtures/v2-widget-plugin.js';
import type { ToolsHandle } from './fixtures/v2-widget-plugin.js';
import { checkConformance } from './conformance.js';
import { contractOf, validateManifest } from './manifest.js';
import type { Manifest } from './manifest.js';
import {
  defineHandle,
  defineManifestV2,
  definePluginV2,
  defineProvide,
  defineSubscribes,
  leafShapeOf,
} from './v2.js';
import type { EventsHandle, HandlesOf, LogHandle, ProvidedOf } from './v2.js';

interface Metrics {
  count(name: string): void;
}

const tools = defineHandle<ToolsHandle>()('tools', '^2.0.0');
const metrics = defineHandle<Metrics>()('metrics', '^1.0.0', { optional: true });
const exportsService = defineProvide<{ read(): string }>()('exports', '1.0.0');

const config = z.strictObject({});
const base = {
  id: 'p',
  version: '1.0.0',
  owner: 'o',
  config,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
} as const;

describe('v2：handle 的型別由 manifest 的 consumes 推出來', () => {
  it('必要依賴是必要屬性、optional 的是可選屬性、log 每列都有', () => {
    const manifest = defineManifestV2({
      ...base,
      contract: 'v2',
      provides: [],
      consumes: [tools, metrics],
    });
    expect(manifest.consumes.map((consume) => consume.token)).toEqual(['tools', 'metrics']);
    type H = HandlesOf<typeof manifest.consumes>;
    expectTypeOf<H['tools']>().toEqualTypeOf<ToolsHandle>();
    expectTypeOf<H['metrics']>().toEqualTypeOf<Metrics | undefined>();
    expectTypeOf<H['log']>().toEqualTypeOf<LogHandle>();
    expectTypeOf<{ log: LogHandle; tools: ToolsHandle }>().toExtend<H>();
    expectTypeOf<{ log: LogHandle }>().not.toExtend<H>();
  });

  it('apply 讀 manifest 沒宣告的 handle 是編譯錯', () => {
    definePluginV2({
      manifest: v2WidgetManifest,
      apply(handles) {
        // @ts-expect-error `metrics` 沒在 consumes 宣告
        void handles.metrics;
        void handles.tools;
      },
    });
    expect(true).toBe(true);
  });

  it('config 的型別取自 manifest 的 schema（輸出面，預設值已套用）', () => {
    expectTypeOf<Parameters<typeof v2WidgetPlugin.apply>[1]>().toEqualTypeOf<{ label: string }>();
  });

  it('提供服務：provides 宣告的服務是 apply 的回傳；沒宣告就不回東西', () => {
    const providing = defineManifestV2({
      ...base,
      contract: 'v2',
      provides: [exportsService],
      consumes: [],
    });
    expectTypeOf<ProvidedOf<typeof providing.provides>>().toEqualTypeOf<{
      readonly exports: { read(): string };
    }>();
    expectTypeOf<ProvidedOf<typeof v2WidgetManifest.provides>>().toEqualTypeOf<void>();
    definePluginV2({
      manifest: providing,
      apply: () => ({ exports: { read: () => 'x' } }),
    });
    definePluginV2({
      manifest: providing,
      // @ts-expect-error 宣告了 exports 卻沒回
      apply: () => undefined,
    });
  });
});

describe('contract 欄', () => {
  const raw = {
    id: 'p',
    version: '1.0.0',
    owner: 'o',
    provides: [],
    consumes: [],
    config,
    reload: { code: 'restart', config: 'next-thread' },
    capabilities: [],
  };

  it('缺欄當 v1-cordis；寫 v2 就是 v2；兩者都通過驗證', () => {
    const legacy: Manifest = validateManifest(raw, 'row');
    expect(legacy.contract).toBeUndefined();
    expect(contractOf(legacy)).toBe('v1-cordis');
    expect(contractOf(validateManifest({ ...raw, contract: 'v2' }, 'row'))).toBe('v2');
    expect(contractOf(validateManifest({ ...raw, contract: 'v1-cordis' }, 'row'))).toBe(
      'v1-cordis',
    );
  });

  it('不認得的值被拒', () => {
    expect(() => validateManifest({ ...raw, contract: 'v3' }, 'row')).toThrow('contract');
  });

  it('v2 manifest 是合格的 manifest：同一個驗證函式收得下', () => {
    expect(contractOf(validateManifest(v2WidgetManifest, 'row'))).toBe('v2');
  });
});

describe('舊套件遇到 contract: v2', () => {
  it('manifest 那一格就停，不往下跑 Cordis 的格子；缺欄的 manifest 不受影響（結果見各插件自己的測試）', async () => {
    const failures = await checkConformance({
      row: 'v2-widget',
      module: { manifest: v2WidgetManifest, apply: () => undefined },
      residue: () => 0,
    });
    expect(failures.map((failure) => failure.check)).toEqual(['manifest']);
    expect(failures[0]?.message).toContain("contract: 'v2'");
  });
});

describe('葉子形狀', () => {
  it('帶 manifest 的 provides，apply 的回傳原樣交給葉子', async () => {
    const providing = defineManifestV2({
      ...base,
      contract: 'v2',
      provides: [exportsService],
      consumes: [],
    });
    const exports = { read: () => 'x' };
    const leaf = leafShapeOf(definePluginV2({ manifest: providing, apply: () => ({ exports }) }));
    expect(leaf.provides).toEqual([{ token: 'exports', version: '1.0.0' }]);
    await expect(
      Promise.resolve(leaf.apply({} as never, {} as never, new AbortController().signal)),
    ).resolves.toEqual({ exports });
  });
});

describe('subscribes（#3467）', () => {
  interface Table {
    'x/run'(value: string): void;
    'x/stop'(count: number): void;
    'x/other'(): void;
  }
  const manifestOf = () =>
    defineManifestV2({
      ...base,
      contract: 'v2',
      provides: [],
      consumes: [],
      subscribes: defineSubscribes<Table>()('x/run', 'x/stop'),
    });

  it('v2 manifest 收得下，葉子形狀帶同一份清單；沒宣告的是空的', () => {
    const manifest = manifestOf();
    expect(validateManifest(manifest, 'row').subscribes).toEqual(['x/run', 'x/stop']);
    expect(leafShapeOf({ manifest, apply: () => undefined }).subscribes).toEqual([
      'x/run',
      'x/stop',
    ]);
    expect(leafShapeOf(v2WidgetPlugin).subscribes).toEqual([]);
  });

  it('events.on 只收宣告過的名字，監聽者的簽名取自事件表；事件表裡沒有的名字不能宣告', () => {
    definePluginV2({
      manifest: manifestOf(),
      apply(handles) {
        expectTypeOf(handles.events).toEqualTypeOf<EventsHandle<Table, 'x/run' | 'x/stop'>>();
        const off = () => {
          handles.events.on('x/run', (value) => void value.toUpperCase());
          // @ts-expect-error `x/other` 沒在 subscribes 宣告
          handles.events.on('x/other', () => undefined);
        };
        void off;
      },
    });
    // @ts-expect-error 事件表裡沒有這個名字
    defineSubscribes<Table>()('x/missing');
    definePluginV2({
      manifest: v2WidgetManifest,
      apply(handles) {
        // @ts-expect-error 沒宣告 subscribes 的列沒有 events
        void handles.events;
      },
    });
    expect(true).toBe(true);
  });

  it('形狀不合被拒：不是字串陣列、重複、或不是 v2', () => {
    const raw = { ...manifestOf() };
    expect(() => validateManifest({ ...raw, subscribes: 'x/run' }, 'row')).toThrow('subscribes');
    expect(() => validateManifest({ ...raw, subscribes: [''] }, 'row')).toThrow('subscribes');
    expect(() => validateManifest({ ...raw, subscribes: ['a', 'a'] }, 'row')).toThrow('不能重複');
    expect(() => validateManifest({ ...raw, contract: 'v1-cordis' }, 'row')).toThrow(
      "只有 contract: 'v2'",
    );
  });
});
