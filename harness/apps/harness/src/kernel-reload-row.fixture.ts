/**
 * 只在測試用的 `v2` 插件：照 `label` 登記工具、閘門與命令，收回時可以停住、拋錯或永不回。
 *
 * @module
 */

import type { CommandRegistry } from '@nexus/commands';
import { createEchoTool } from '@nexus/plugin-echo';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import type { ReloadStall } from './kernel-reload-stall.fixture.js';

export const RELOAD_ROW_ID = 'reload-row';

export const reloadTool = (label: string): string => `reload_tool_${label}`;
export const reloadCommand = (label: string): string => `reload-${label}`;

export const configSchema = z.strictObject({
  label: z.string().default('a'),
  onDispose: z.enum(['none', 'hold', 'never', 'throw']).default('none'),
  fail: z.boolean().default(false),
  /** `true` 掛得好好的、什麼都不登記。 */
  silent: z.boolean().default(false),
  onFirstDispose: z.enum(['none', 'hold']).default('none'),
});

const stall = defineHandle<ReloadStall>()('kernelReloadStall', '^1.0.0');
const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');
const commands = defineHandle<CommandRegistry>()('commands', '^1.0.0');

export const manifest = defineManifestV2({
  id: RELOAD_ROW_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [stall, tools, commands],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles, config) {
    if (config.fail) throw new Error('掛上時拋錯');
    handles.kernelReloadStall.disposer(config.onDispose);
    if (config.silent) return;
    handles.tools.register({ ...createEchoTool(config.label), name: reloadTool(config.label) });
    handles.tools.gate!(async () => ({ kind: 'allow' }));
    handles.commands.register({
      name: reloadCommand(config.label),
      description: '重讀探針',
      recordInput: false,
      handler: () => Promise.resolve({ kind: 'success', text: config.label }),
    });
    handles.kernelReloadStall.disposer(config.onFirstDispose);
  },
});
