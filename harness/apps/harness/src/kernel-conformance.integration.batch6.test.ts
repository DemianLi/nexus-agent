import { fileURLToPath } from 'node:url';

import { manifest, MCP_HOST_BRIDGE_SERVICE, plugin } from '@nexus/plugin-mcp';
import { leafShapeOf } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { MCP_HOST_INTERFACE_NAMES } from './kernel-tree.js';
import { checkKernelConformance } from './kernel-conformance.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';

const GUARD = { timeout: 120_000 };

const CONFIG = {
  serverName: 'srv',
  connection: {
    transport: 'stdio',
    command: process.execPath,
    args: [
      '--import',
      'tsx',
      fileURLToPath(
        new URL('../../../packages/nexus-plugin-mcp/src/fixture-server.ts', import.meta.url),
      ),
    ],
    env: { FIXTURE_INSTRUCTIONS: '這台伺服器的用法。' },
  },
};

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;

function bindings(release: boolean): () => Bindings {
  return () => {
    const live = new Set<object>();
    return {
      handles: {
        ...Object.fromEntries(
          MCP_HOST_INTERFACE_NAMES.map((name) => [
            name,
            () => ({ forThread: () => Promise.resolve(undefined) }),
          ]),
        ),
        tools: (scope: RowScope) => ({
          threadSource: () => {
            const token = {};
            live.add(token);
            if (!release) return;
            const dispose = (): void => {
              live.delete(token);
            };
            scope.defer(dispose);
            return dispose;
          },
        }),
      },
      residue: () => live.size,
      // 每輪開頭那一位只有 per-thread 的門面才掛（`lateMount`）。
      threadServices: { [MCP_HOST_BRIDGE_SERVICE]: { lateMount: true } },
      samples: {
        'thread:admit': [['mcp__srv__echo']],
        'thread:section': [[{ call: undefined }]],
        'thread:round': [[{ signal: new AbortController().signal, problemWith: () => undefined }]],
      },
    };
  };
}

const target = (): KernelConformanceTarget => ({
  row: 'mcp',
  manifest,
  plugin: leafShapeOf(plugin),
  config: CONFIG,
  bindings: bindings(true),
});

describe.skipIf(BIN === undefined)(
  '批 6 的新一致性套件：真的內核加真的葉子（#3414）',
  GUARD,
  () => {
    it('mcp（contract: v2）十格全綠，而且真的跑了', async () => {
      const result = await checkKernelConformance(target());
      expect(result.failures).toEqual([]);
      expect(result.ran).toBe(true);
    });

    it('突變：把 tools 從 manifest 拿掉、apply 仍用 → 掛不上來，unload 紅', async () => {
      const result = await checkKernelConformance({
        ...target(),
        manifest: { ...manifest, consumes: [] },
      });
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toContain('unload');
      expect(result.failures.map((failure) => failure.message).join('\n')).toContain('掛不上來');
    });

    it('突變：卸載後不撤逐條 thread 的來源 → unload 紅，指名活資源沒回到掛載前', async () => {
      const result = await checkKernelConformance({ ...target(), bindings: bindings(false) });
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toEqual(['unload']);
      expect(result.failures[0]?.message).toContain('卸載後活資源是 1，掛載前是 0');
    });
  },
);
