import { v2 as echoV2, manifest as echoManifest } from '@nexus/plugin-echo';
import { z } from 'zod';
import { v2WidgetLeaf, v2WidgetManifest } from '@nexus/sdk/src/fixtures/v2-widget-plugin.js';
import { describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';

const GUARD = { timeout: 120_000 };

/** 登記處：登記進去的東西經 `scope.defer` 交給這一列保管，卸載時收回。 */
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
  it('fixture（contract: v2）七格全綠，而且真的跑了', async () => {
    const result = await checkKernelConformance(widgetTarget());
    expect(result).toEqual({ ran: true, failures: [] });
  });

  it('echo 的 v2 匯出（manifest 照舊 v1-cordis，這裡只在測試裡標 v2）全綠', async () => {
    const result = await checkKernelConformance({
      row: 'echo',
      manifest: { ...echoManifest, contract: 'v2' },
      plugin: echoV2,
      config: { prefix: '回聲' },
      bindings: () => registry(),
    });
    expect(result.failures).toEqual([]);
    expect(result.ran).toBe(true);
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

    it('設定 schema 不是 strictObject 就收下不認得的鍵：不過（config）', async () => {
      const loose = z.object({ label: z.string().default('widget') });
      const result = await checkKernelConformance(
        widgetTarget({
          manifest: { ...v2WidgetManifest, config: loose },
          plugin: { ...v2WidgetLeaf, config: loose },
        }),
      );
      expect(result.failures.map((failure) => failure.check)).toContain('manifest');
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
