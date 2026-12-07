import { manifest, plugin } from '@nexus/plugin-system-prompt';
import { leafShapeOf } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';

const noHandles = () => ({ handles: {}, residue: () => 0 });

const CONFIG = { personaPrefix: '你是 {{model}}。', personaSuffix: '在 {{cwd}}。' };

describe.skipIf(BIN === undefined)(
  'system-prompt 的新一致性套件：真的內核加真的葉子（#3801）',
  { timeout: 120_000 },
  () => {
    it('contract: v2 全格全綠，而且真的跑了', async () => {
      const result = await checkKernelConformance({
        row: 'system-prompt',
        manifest,
        plugin: leafShapeOf(plugin),
        config: CONFIG,
        bindings: noHandles,
      });
      expect(result.failures).toEqual([]);
      expect(result.ran).toBe(true);
    });

    it('突變：manifest 宣告提供 systemPrompt、apply 卻不回傳它 → 紅', async () => {
      const result = await checkKernelConformance({
        row: 'system-prompt',
        manifest,
        plugin: { ...leafShapeOf(plugin), apply: () => ({}) },
        config: CONFIG,
        bindings: noHandles,
      });
      expect(result.ran).toBe(true);
      expect(result.failures.length).toBeGreaterThan(0);
    });
  },
);
