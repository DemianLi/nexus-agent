/**
 * 批 1（echo、memory、ask-user、agent-instructions、time-context，#3409）的新一致性套件：每顆插件走真的組合行程加真的葉子薄層，
 * 七格（`contract`、`manifest`、`handles`、`config`、`unload`、`missing`、`stale`）全綠，而且真的跑了（`ran` 為真）。
 *
 * handle 的另一頭是測試自己的登記處：每個登記進去的東西都經 `scope.defer` 交給這一列保管，`residue` 數登記處裡還活著的東西。
 */

import {
  manifest as agentInstructionsManifest,
  plugin as agentInstructions,
} from '@nexus/plugin-agent-instructions';
import { manifest as askUserManifest, plugin as askUser } from '@nexus/plugin-ask-user';
import { manifest as echoManifest, plugin as echo } from '@nexus/plugin-echo';
import { manifest as memoryManifest, plugin as memory } from '@nexus/plugin-memory';
import { manifest as timeContextManifest, plugin as timeContext } from '@nexus/plugin-time-context';
import { leafShapeOf } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';

const GUARD = { timeout: 120_000 };

/** 一個登記處：`take` 登記一個東西、交 disposer 給這一列；`live` 是還活著的數量。 */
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

const bindingsOf: Record<string, () => Bindings> = {
  echo: () => {
    const items = registry();
    return {
      handles: { tools: (scope) => ({ register: () => items.take(scope) }) },
      residue: () => items.live.size,
    };
  },
  memory: () => {
    const items = registry();
    return {
      handles: { memory: (scope) => ({ addSource: () => items.take(scope) }) },
      residue: () => items.live.size,
    };
  },
  'ask-user': () => {
    const items = registry();
    return {
      handles: {
        tools: (scope) => ({ register: () => items.take(scope) }),
        approvalChannel: () => ({ current: () => ({ kind: 'human' }) }),
      },
      residue: () => items.live.size,
    };
  },
  'agent-instructions': () => {
    const items = registry();
    return {
      handles: {
        agentLoop: (scope) => ({ preStep: () => items.take(scope) }),
        fs: () => ({ forCall: () => ({ kind: 'not-attached' }) }),
      },
      residue: () => items.live.size,
    };
  },
  'time-context': () => {
    const items = registry();
    return {
      handles: {
        agentLoop: (scope) => ({ preStep: () => items.take(scope) }),
        sessionLookup: () => ({ forCall: () => ({ kind: 'not-attached' }) }),
      },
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
  { row: 'echo', manifest: echoManifest, plugin: echo, config: { prefix: '回聲' } },
  { row: 'memory', manifest: memoryManifest, plugin: memory, config: {} },
  { row: 'ask-user', manifest: askUserManifest, plugin: askUser, config: {} },
  {
    row: 'agent-instructions',
    manifest: agentInstructionsManifest,
    plugin: agentInstructions,
    config: {},
  },
  { row: 'time-context', manifest: timeContextManifest, plugin: timeContext, config: {} },
] as never;

describe.skipIf(BIN === undefined)(
  '批 1 的新一致性套件：真的內核加真的葉子（#3409）',
  GUARD,
  () => {
    for (const target of TARGETS) {
      it(`${target.row}（contract: v2）七格全綠，而且真的跑了`, async () => {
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
      it('把 tools 從 manifest 的 consumes 拿掉、apply 仍用 → 掛不上來，unload 紅', async () => {
        const result = await checkKernelConformance({
          row: 'echo',
          manifest: { ...echoManifest, consumes: [] },
          plugin: leafShapeOf(echo),
          config: { prefix: '回聲' },
          bindings: bindingsOf.echo!,
        });
        expect(result.ran).toBe(true);
        expect(result.failures.map((failure) => failure.check)).toContain('unload');
        expect(result.failures.map((failure) => failure.message).join('\n')).toContain('掛不上來');
      });

      it('dispose 漏收一個 effect（登記了卻沒交 disposer）→ unload 紅，指名活資源沒回到掛載前', async () => {
        const result = await checkKernelConformance({
          row: 'echo',
          manifest: echoManifest,
          plugin: leafShapeOf(echo),
          config: { prefix: '回聲' },
          bindings: () => {
            const live = new Set<object>();
            return {
              handles: {
                tools: () => ({
                  register: () => {
                    live.add({});
                  },
                }),
              },
              residue: () => live.size,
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
