import { fileURLToPath } from 'node:url';

import { manifest, MCP_HOST_BRIDGE_SERVICE, plugin } from '@nexus/plugin-mcp';
import { leafShapeOf } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';

import { BIN } from './kernel-composition-testkit.js';
import { MCP_HOST_INTERFACE_NAMES } from './kernel-tree.js';
import { MCP_HOST_ROW_SERVICE } from '@nexus/tools';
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

/**
 * 量 hook 用的假宿主門面：`open` 回一支工具與指引。只有量 hook 的那條假 thread 拿得到它（真葉子的 `thread.services` 沒有），
 * 所以其餘各格照舊由 TypeScript 自己連；走宿主才接 `thread:agent/pre-step`。
 */
const HOST_BRIDGE = {
  call(
    _service: string,
    _method: string,
    _payload: unknown,
    options: { onChunk?: (chunk: unknown) => void } = {},
  ): Promise<never> {
    const document = JSON.stringify({
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
      instructions: '### MCP server: srv\n\n這台伺服器的用法。',
      warning: null,
    });
    options.onChunk?.(document);
    options.onChunk?.({ ready: { chunks: 1, bytes: Buffer.byteLength(document, 'utf8') } });
    return new Promise<never>(() => undefined);
  },
  onReady: () => () => undefined,
};

interface SourceThread {
  readonly services: { get(name: string): unknown };
}

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;

function bindings(release: boolean): () => Bindings {
  return () => {
    const live = new Set<object>();
    return {
      handles: {
        ...Object.fromEntries(
          MCP_HOST_INTERFACE_NAMES.map((name) => [
            name,
            () => ({
              forThread: (thread?: SourceThread) =>
                Promise.resolve(
                  name === MCP_HOST_ROW_SERVICE &&
                    thread?.services.get(MCP_HOST_BRIDGE_SERVICE) === HOST_BRIDGE
                    ? (config: { serverName: string }) => ({ serverName: config.serverName })
                    : undefined,
                ),
            }),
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
      threadServices: { [MCP_HOST_BRIDGE_SERVICE]: HOST_BRIDGE },
      samples: {
        'thread:admit': [['mcp__srv__echo']],
        'thread:section': [[{ call: undefined }]],
        'thread:agent/pre-step': [
          [{ threadId: 'thread', step: 1, signal: new AbortController().signal }],
        ],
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
