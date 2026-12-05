import { manifest as presentManifest, plugin as present } from '@nexus/plugin-present';
import { manifest as quickjsManifest, plugin as quickjs } from '@nexus/plugin-quickjs';
import { manifest as todoManifest, plugin as todo } from '@nexus/plugin-todo';
import { leafShapeOf } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { toolExec } from './kernel-conformance-hooks.testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';

const GUARD = { timeout: 120_000 };

function registry() {
  const live = new Set<object>();
  const take = (scope: RowScope): object => {
    const token = {};
    live.add(token);
    scope.defer(() => {
      live.delete(token);
    });
    return token;
  };
  return { live, take };
}

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;

const notAttached = () => ({ kind: 'not-attached' }) as const;

const bindingsOf: Record<string, () => Bindings> = {
  todo: () => {
    const items = registry();
    return {
      handles: {
        tools: (scope) => ({ register: () => items.take(scope) }),
        sessionLookup: () => ({ forCall: notAttached }),
      },
      residue: () => items.live.size,
    };
  },
  present: () => {
    const items = registry();
    return {
      handles: {
        tools: (scope) => ({
          register: () => items.take(scope),
          onResult: () => items.take(scope),
        }),
        sessionLookup: () => ({ forCall: notAttached }),
        fs: () => ({ forCall: notAttached }),
      },
      residue: () => items.live.size,
      samples: { 'tools:onResult': [[toolExec('conformance-tool'), { isError: false }]] },
    };
  },
  quickjs: () => {
    const items = registry();
    return {
      handles: { tools: (scope) => ({ register: () => items.take(scope) }) },
      residue: () => items.live.size,
    };
  },
};

const TARGETS: readonly {
  row: string;
  manifest: unknown;
  plugin: Parameters<typeof leafShapeOf>[0];
  config: Record<string, unknown>;
}[] = [
  { row: 'todo', manifest: todoManifest, plugin: todo, config: { allowParallelInProgress: true } },
  { row: 'present', manifest: presentManifest, plugin: present, config: {} },
  { row: 'quickjs', manifest: quickjsManifest, plugin: quickjs, config: {} },
] as never;

describe.skipIf(BIN === undefined)(
  '批 2 的新一致性套件：真的內核加真的葉子（#3410）',
  GUARD,
  () => {
    for (const target of TARGETS) {
      it(`${target.row}（contract: v2）十格全綠，而且真的跑了`, async () => {
        const result = await checkKernelConformance({
          row: target.row,
          manifest: target.manifest,
          plugin: leafShapeOf(target.plugin),
          config: target.config,
          bindings: bindingsOf[target.row]!,
        });
        expect(result.failures).toEqual([]);
        expect(result.ran).toBe(true);
      });
    }

    describe('突變：兩個會紅（卡的〈判斷表〉）', () => {
      it('把 tools 從 todo 的 manifest 拿掉、apply 仍用 → 掛不上來，unload 紅', async () => {
        const result = await checkKernelConformance({
          row: 'todo',
          manifest: { ...todoManifest, consumes: todoManifest.consumes.slice(1) },
          plugin: leafShapeOf(todo),
          config: { allowParallelInProgress: true },
          bindings: bindingsOf.todo!,
        });
        expect(result.ran).toBe(true);
        expect(result.failures.map((failure) => failure.check)).toContain('unload');
        expect(result.failures.map((failure) => failure.message).join('\n')).toContain('掛不上來');
      });

      it('present 的 onResult 登記了卻沒交 disposer → unload 紅，指名活資源沒回到掛載前', async () => {
        const result = await checkKernelConformance({
          row: 'present',
          manifest: presentManifest,
          plugin: leafShapeOf(present),
          config: {},
          bindings: () => {
            const items = registry();
            const leaked = new Set<object>();
            return {
              handles: {
                tools: (scope) => ({
                  register: () => items.take(scope),
                  onResult: () => {
                    leaked.add({});
                  },
                }),
                sessionLookup: () => ({ forCall: notAttached }),
                fs: () => ({ forCall: notAttached }),
              },
              residue: () => items.live.size + leaked.size,
              samples: { 'tools:onResult': [[toolExec('conformance-tool'), { isError: false }]] },
            };
          },
        });
        expect(result.ran).toBe(true);
        expect(result.failures.map((failure) => failure.check)).toEqual(['unload']);
        expect(result.failures[0]?.message).toContain('卸載後活資源是 1，掛載前是 0');
      });
    });
  },
);
