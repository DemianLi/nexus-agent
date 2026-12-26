/**
 * mcp 的五個宿主介面經 `consumes`（`provider: host`）取。真的組合行程加真的葉子：
 * 宣告了的列取得到（取之前過內核授權），沒宣告的列五個介面各被拒（`denied:`），內核稽核（`AccessDenied`）各有一筆。
 */

import { PairClient } from '@nexus/host-bridge';
import { manifest as echoManifest, plugin as echoPlugin } from '@nexus/plugin-echo';
import { manifest as mcpManifest, plugin as mcpPlugin } from '@nexus/plugin-mcp';
import { MCP_CREDENTIALS_SERVICE, MCP_HOST_ROW_SERVICE } from '@nexus/tools';
import { leafShapeOf } from '@nexus/sdk/v2';
import { afterEach, describe, expect, it } from 'vitest';

import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import type { AnyLeafPlugin, KernelLeaf } from './kernel-leaf.js';
import { kernelManifestOf, kernelTreeDocument, MCP_HOST_INTERFACE_NAMES } from './kernel-tree.js';
import { LeafTree } from './leaf-tree.js';

interface Joined {
  readonly client: PairClient;
  readonly kernel: KernelLeaf;
  readonly seen: Record<string, { forThread(thread: object): Promise<unknown> }>;
}

async function join(composition: Composition): Promise<Joined> {
  const seen: Joined['seen'] = {};
  const mcpShape = leafShapeOf(mcpPlugin);
  const plugins: Record<string, AnyLeafPlugin> = {
    echo: leafShapeOf(echoPlugin),
    mcp: {
      config: mcpShape.config,
      apply: (handles: never, config: never, signal: AbortSignal) => {
        for (const name of MCP_HOST_INTERFACE_NAMES) {
          const handle = (handles as Record<string, unknown>)[name];
          if (handle !== undefined) seen[name] = handle as Joined['seen'][string];
        }
        void signal;
        void config;
        return undefined;
      },
    },
  };
  const bridge: { client?: PairClient } = {};
  const kernel = createKernelLeaf(
    new LeafTree(),
    async (body) => {
      await bridge.client?.call('report', { ...body });
    },
    async (rows) => {
      return bridge.client?.call('tree', { rows: rows as never });
    },
    () => undefined,
    plugins,
    async (row, service) => {
      await bridge.client?.call('take_service', { row, service });
    },
  );
  const client = await PairClient.connect({
    socketPath: composition.pairSocket,
    startupDeadlineMs: 20_000,
    register: { tools: [], hooks: [] },
    methods: kernel.methods(),
  });
  bridge.client = client;
  return { client, kernel, seen };
}

describe.skipIf(BIN === undefined)(
  'mcp 的宿主介面：provider: host 與內核授權',
  { timeout: 60_000 },
  () => {
    const compositions: Composition[] = [];
    const clients: PairClient[] = [];

    afterEach(async () => {
      for (const client of clients.splice(0)) client.close();
      for (const one of compositions.splice(0)) await one.stop();
    });

    async function start(): Promise<{ one: Composition; joined: Joined }> {
      const one = await Composition.start({
        ...kernelTreeDocument(),
        rows: [
          {
            manifest: kernelManifestOf(mcpManifest),
            config: {
              serverName: 'srv',
              connection: { transport: 'stdio', command: process.execPath },
            },
          },
          { manifest: kernelManifestOf(echoManifest), config: {} },
        ],
      });
      compositions.push(one);
      const joined = await join(one);
      clients.push(joined.client);
      await until(
        'mcp 與 echo 都掛上',
        () => Object.keys(joined.seen).length === MCP_HOST_INTERFACE_NAMES.length,
        () => one.log(),
      );
      return { one, joined };
    }

    it('宣告了 provider: host 的 mcp 列：五個介面的 handle 都給，取用過內核授權；值與 thread 物件無關，只有宿主列與憑證兩樣有值（#2699）', async () => {
      const { one, joined } = await start();
      for (const name of MCP_HOST_INTERFACE_NAMES) {
        // 選配的宿主介面在第一次掛上之後才綁得到時，內核會讓那一列重載一次；取用要用最新那一代的 handle。
        let outcome: unknown = 'pending';
        await until(
          `${name} 取得到`,
          () => {
            void joined.seen[name]?.forThread({}).then(
              (value) => (outcome = value),
              () => (outcome = 'rejected'),
            );
            return outcome !== 'pending' && outcome !== 'rejected';
          },
          () => one.log(),
        );
        if (name === MCP_HOST_ROW_SERVICE) {
          expect((outcome as (config: object) => unknown)({ serverName: 'notes' }), name).toEqual({
            serverName: 'notes',
          });
        } else if (name === MCP_CREDENTIALS_SERVICE) {
          expect((outcome as { resolve(name: string): string }).resolve('X'), name).toBe(
            'credential-held-by-the-host',
          );
        } else {
          expect(outcome, name).toBeUndefined();
        }
      }
    });

    it.each(MCP_HOST_INTERFACE_NAMES)(
      '沒宣告 %s 的列直接取用：內核回 denied，稽核（AccessDenied）有這一筆',
      async (name) => {
        const { one, joined } = await start();
        await expect(
          joined.client.call('take_service', { row: 'echo', service: name }),
        ).rejects.toThrow(/denied:/);
        await until(
          `${name} 的 AccessDenied 進了稽核`,
          () =>
            one
              .log()
              .split('\n')
              .some(
                (line) =>
                  line.includes('AccessDenied') &&
                  line.includes('name: "echo"') &&
                  line.includes(`service: "${name}"`),
              ),
          () => one.log(),
        );
      },
    );
  },
);
