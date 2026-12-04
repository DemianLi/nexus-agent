import { manifest, plugin } from '@nexus/plugin-submit-record';
import { leafShapeOf } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;

function bindings(): Bindings {
  const live = new Set<object>();
  const take = (scope: RowScope): object => {
    const token = {};
    live.add(token);
    scope.defer(() => {
      live.delete(token);
    });
    return token;
  };
  return {
    handles: {
      tools: (scope) => ({ register: () => take(scope), gateRules: () => take(scope) }),
      fs: () => ({ forCall: () => ({ kind: 'not-attached' }) }),
    },
    residue: () => live.size,
  };
}

describe.skipIf(BIN === undefined)(
  'submit-record 的新一致性套件：真的內核加真的葉子（#3465）',
  { timeout: 120_000 },
  () => {
    it('contract: v2 全格全綠，而且真的跑了', async () => {
      const result = await checkKernelConformance({
        row: 'submit-record',
        manifest,
        plugin: leafShapeOf(plugin),
        config: {},
        bindings,
      });
      expect(result.failures).toEqual([]);
      expect(result.ran).toBe(true);
    });

    it('突變：把 tools 從 manifest 拿掉、apply 仍用 → 掛不上來，unload 紅', async () => {
      const result = await checkKernelConformance({
        row: 'submit-record',
        manifest: {
          ...manifest,
          consumes: manifest.consumes.filter((item) => item.token !== 'tools'),
        },
        plugin: leafShapeOf(plugin),
        config: {},
        bindings,
      });
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toContain('unload');
      expect(result.failures.map((failure) => failure.message).join('\n')).toContain('掛不上來');
    });
  },
);
