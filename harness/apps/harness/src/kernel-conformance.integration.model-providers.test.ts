import { manifest as liveManifest, plugin as live } from '@nexus/plugin-model-live';
import { manifest as scriptManifest, plugin as script } from '@nexus/plugin-model-script';
import { leafShapeOf } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';

const GUARD = { timeout: 120_000 };

const TARGETS = [
  { row: 'live-model', manifest: liveManifest, plugin: live, config: {} },
  {
    row: 'cli-script',
    manifest: scriptManifest,
    plugin: script,
    config: { turns: [{ content: '好。' }] },
  },
] as const;

const noHandles = () => ({ handles: {}, residue: () => 0 });

describe.skipIf(BIN === undefined)('模型供應端的新一致性套件：真的內核加真的葉子', GUARD, () => {
  for (const target of TARGETS) {
    it(`${target.row}（contract: v2）十格全綠，而且真的跑了`, async () => {
      const result = await checkKernelConformance({
        row: target.row,
        manifest: target.manifest,
        plugin: leafShapeOf(target.plugin as never),
        config: target.config,
        bindings: noHandles,
      });
      expect(result.failures).toEqual([]);
      expect(result.ran).toBe(true);
    });
  }

  it('突變：live-model 的 apply 少回 model.catalog → 紅', async () => {
    const result = await checkKernelConformance({
      row: 'live-model',
      manifest: liveManifest,
      plugin: {
        ...leafShapeOf(live as never),
        apply: (handles: never, config: never, signal: never) => {
          const { 'model.catalog': _dropped, ...rest } = live.apply(
            handles,
            config,
            signal,
          ) as Record<string, unknown>;
          return rest;
        },
      } as never,
      config: {},
      bindings: noHandles,
    });
    expect(result.ran).toBe(true);
    expect(result.failures.length).toBeGreaterThan(0);
  });
});
