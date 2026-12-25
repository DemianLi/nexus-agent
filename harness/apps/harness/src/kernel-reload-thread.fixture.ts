/**
 * 只在測試用的 `v2` 插件：在清單那一層掛得好好的，到組某一條 thread 時才可能掉。`fail` 決定掉法；
 * 沒宣告任何 `hooks`，掉了對話照開。{@link applyThreadProbe} 給宣告了擋工具接法的那一顆共用。
 *
 * @module
 */

import { createEchoTool } from '@nexus/plugin-echo';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

export const RELOAD_THREAD_ID = 'reload-thread';

export const configSchema = z.strictObject({
  /**
   * `base-name` 登記基座保留的工具名、`source-throws` 讓逐 thread 來源拋錯、
   * `thread-collision` 讓逐 thread 工具撞到別列的 `reload_tool_x`。
   */
  fail: z.enum(['none', 'base-name', 'source-throws', 'thread-collision']).default('none'),
});

const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export function applyThreadProbe(
  registry: ToolRegistry,
  { fail }: z.output<typeof configSchema>,
): void {
  if (fail === 'base-name') registry.register({ ...createEchoTool('base'), name: 'read_file' });
  registry.threadSource!((thread) => {
    if (fail === 'source-throws') throw new Error('來源拋錯');
    if (fail === 'thread-collision') {
      thread.register({ ...createEchoTool('collide'), name: 'reload_tool_x' });
    }
  });
}

export const manifest = defineManifestV2({
  id: RELOAD_THREAD_ID,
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
    applyThreadProbe(handles.tools, config);
  },
});
