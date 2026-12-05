import { manifest as echoManifest, plugin as echoPlugin } from '@nexus/plugin-echo';
import { leafShapeOf } from '@nexus/sdk/v2';
import { z } from 'zod';
import { v2WidgetLeaf, v2WidgetManifest } from '@nexus/sdk/src/fixtures/v2-widget-plugin.js';
import { describe, expect, it } from 'vitest';

import { BIN, HOOKS_BIN } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import { stepPayload, toolExec } from './kernel-conformance-hooks.testkit.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import * as events from './kernel-events.fixture.js';

const GUARD = { timeout: 120_000 };

function registry(
  options: { readonly leak?: boolean } = {},
): ReturnType<KernelConformanceTarget['bindings']> & { readonly entries: Set<unknown> } {
  const entries = new Set<unknown>();
  const register = (scope: { defer(dispose: () => void): void }) => (item: unknown) => {
    entries.add(item);
    if (options.leak !== true) scope.defer(() => entries.delete(item));
  };
  return {
    entries,
    handles: {
      tools: (scope) => ({ register: register(scope) }),
    },
    residue: () => entries.size,
  };
}

function widgetTarget(overrides: Partial<KernelConformanceTarget> = {}): KernelConformanceTarget {
  return {
    row: 'v2-widget',
    manifest: v2WidgetManifest,
    plugin: v2WidgetLeaf,
    bindings: () => registry(),
    ...overrides,
  };
}

describe.skipIf(BIN === undefined)('新一致性套件：真的內核加真的葉子（#3028）', GUARD, () => {
  it('fixture（contract: v2）十格全綠，而且真的跑了', async () => {
    const result = await checkKernelConformance(widgetTarget());
    expect(result).toEqual({ ran: true, failures: [] });
  });

  it('echo（contract: v2）十格全綠，而且真的跑了', async () => {
    const result = await checkKernelConformance({
      row: 'echo',
      manifest: echoManifest,
      plugin: leafShapeOf(echoPlugin),
      config: { prefix: '回聲' },
      bindings: () => registry(),
    });
    expect(result.failures).toEqual([]);
    expect(result.ran).toBe(true);
  });

  it('宣告了 subscribes 的列：多拿一個 events handle，十格全綠（#3467）', async () => {
    const result = await checkKernelConformance({
      row: events.EVENTS_ID,
      manifest: events.manifest,
      plugin: leafShapeOf(events),
      bindings: () => {
        const base = registry();
        return {
          ...base,
          samples: {
            'tools/pre-execute': [
              [toolExec(events.EVENTS_TOOL), () => Promise.resolve({ kind: 'allow' })],
            ],
            'tools/execute': [
              [
                toolExec(events.EVENTS_TOOL, { args: { veto: false } }),
                () => Promise.resolve({ kind: 'message', content: 'ok', isError: false }),
              ],
            ],
            'agent/turn-stopping': [[stepPayload()]],
            'tools/result': [[toolExec(events.EVENTS_TOOL), { isError: false }]],
          },
          handles: {
            ...base.handles,
            events: (scope) => ({
              on: (_name: string, listener: unknown) => {
                base.entries.add(listener);
                scope.defer(() => void base.entries.delete(listener));
              },
            }),
          },
        };
      },
    });
    expect(result).toEqual({ ran: true, failures: [] });
  });

  it('葉子收的 subscribes 跟 manifest 的不一樣：manifest 那一格不合格（#3467）', async () => {
    const result = await checkKernelConformance(
      widgetTarget({ plugin: { ...v2WidgetLeaf, subscribes: ['tools/execute'] } }),
    );
    expect(result.failures.map((failure) => failure.check)).toContain('manifest');
  });

  it('換世代不原子撤除的內核：stale-pointers 那一格紅並指名；同一支二進位不開突變時全綠（#3587）', async () => {
    expect(
      HOOKS_BIN,
      'NEXUS_COMPOSITION_HOOKS_BIN 沒設：突變要帶 test-hooks 的組合行程',
    ).toBeDefined();
    const bin = HOOKS_BIN as string;
    const clean = await checkKernelConformance(widgetTarget(), { bin });
    expect(clean).toEqual({ ran: true, failures: [] });

    const mutated = await checkKernelConformance(widgetTarget(), {
      bin,
      env: { NEXUS_COMPOSITION_TEST_NO_ATOMIC_REVOKE: '1' },
    });
    const failure = mutated.failures.find((each) => each.check === 'stale-pointers');
    expect(failure?.message).toContain('列 v2-widget');
    expect(failure?.message).toMatch(/指向舊世代：.*v2-widget 仍是 Active/);
  });

  describe('判斷表（設計 14.2）', () => {
    it('contract: v1-cordis：新套件不跑（ran 為 false），結果指名 contract 那一格', async () => {
      const result = await checkKernelConformance(
        widgetTarget({ manifest: { ...v2WidgetManifest, contract: 'v1-cordis' } }),
      );
      expect(result.ran).toBe(false);
      expect(result.failures.map((failure) => failure.check)).toEqual(['contract']);
    });

    it('沒有 contract 欄：同樣不跑（缺欄當 v1-cordis）', async () => {
      const { contract: _omitted, ...legacy } = v2WidgetManifest;
      const result = await checkKernelConformance(widgetTarget({ manifest: legacy }));
      expect(result.ran).toBe(false);
      expect(result.failures.map((failure) => failure.check)).toEqual(['contract']);
    });

    it('v2 但沒有 manifest：不過，指名 manifest 那一格', async () => {
      const result = await checkKernelConformance(widgetTarget({ manifest: undefined }));
      expect(result.ran).toBe(false);
      expect(result.failures.map((failure) => failure.check)).toEqual(['manifest']);
      expect(result.failures[0]?.message).toContain('v2-widget');
    });

    it('v2 但有一格紅：不過，指名那一顆那一格——登記的東西卸載後沒收回（unload）', async () => {
      const result = await checkKernelConformance(
        widgetTarget({ bindings: () => registry({ leak: true }) }),
      );
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toEqual(['unload']);
      expect(result.failures[0]?.message).toContain('v2-widget');
    });

    it('v2 但沒有斷言可做：掛上後活資源沒變多，量不到卸載，同樣不過（unload）', async () => {
      const result = await checkKernelConformance(
        widgetTarget({ plugin: { config: v2WidgetManifest.config, apply: () => undefined } }),
      );
      expect(result.failures.map((failure) => failure.check)).toContain('unload');
      expect(result.failures[0]?.message).toContain('沒有變多');
    });

    it('宣告了 handle 卻沒有綁定：葉子造不出來，那一列 failed（unload）', async () => {
      const result = await checkKernelConformance(
        widgetTarget({ bindings: () => ({ handles: {}, residue: () => 0 }) }),
      );
      expect(result.failures.map((failure) => failure.check)).toContain('unload');
      expect(result.failures[0]?.message).toContain('tools');
    });

    it('設定 schema 不是 strictObject 就收下不認得的鍵：不過（manifest）', async () => {
      const loose = z.object({ label: z.string().default('widget') });
      const result = await checkKernelConformance(
        widgetTarget({
          manifest: { ...v2WidgetManifest, config: loose },
          plugin: { ...v2WidgetLeaf, config: loose },
        }),
      );
      expect(result.failures.map((failure) => failure.check)).toContain('manifest');
    });

    it('真插件的設定加一條 refine：只有 config-form 紅，指名那一列', async () => {
      const refined = z.strictObject({
        prefix: z
          .string()
          .refine(() => true)
          .default('回聲'),
      });
      const result = await checkKernelConformance({
        row: 'echo',
        manifest: { ...echoManifest, config: refined },
        plugin: { ...leafShapeOf(echoPlugin), config: refined },
        config: { prefix: '回聲' },
        bindings: () => registry(),
      });
      expect(result.failures.map((failure) => failure.check)).toEqual(['config-form']);
      expect(result.failures[0]?.message).toContain('列 echo');
      expect(result.failures[0]?.message).toContain('refine（prefix）');
    });

    it('葉子收的 config 不是 manifest.config 同一個物件：不過（manifest）', async () => {
      const result = await checkKernelConformance(
        widgetTarget({
          plugin: { ...v2WidgetLeaf, config: z.strictObject({ label: z.string().default('x') }) },
        }),
      );
      expect(result.failures.map((failure) => failure.check)).toEqual(['manifest']);
    });
  });
});
