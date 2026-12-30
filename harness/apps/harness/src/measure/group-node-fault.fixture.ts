/**
 * 量具用的 v2 插件（`group-node-driver.ts` 只掛在第 1 格）：一支同步死迴圈的工具，與一個卸載時不回的 `onDispose`。
 *
 * @module
 */

import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import { zodTool } from '@nexus/tools';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

export const FAULT_ID = 'group-node-fault';
export const BLOCK_TOOL = 'gn_block';

export const configSchema = z.strictObject({ hangOnDispose: z.boolean().default(false) });

const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: FAULT_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles, config) {
    handles.tools.register(
      zodTool({
        name: BLOCK_TOOL,
        description: '量具：同步卡住事件迴圈這麼多毫秒。',
        schema: z.object({ ms: z.number() }),
        run: ({ ms }) => {
          const until = performance.now() + ms;
          while (performance.now() < until);
          return { ok: true, content: `卡了 ${String(ms)} 毫秒` };
        },
      }),
    );
    if (config.hangOnDispose) {
      handles.tools.threadSource!((thread) => {
        thread.onDispose(() => new Promise<void>(() => undefined));
      });
    }
  },
});
