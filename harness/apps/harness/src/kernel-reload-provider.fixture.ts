/**
 * 只在測試用的 `v2` 插件：提供 `kernelGreeter`，工具名照設定的 `label`；`delayMs` 是 `apply` 前先等多久。
 *
 * @module
 */

import { setTimeout as sleep } from 'node:timers/promises';

import { createEchoTool } from '@nexus/plugin-echo';
import { defineHandle, defineManifestV2, defineProvide, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import { GREETER_SERVICE } from './kernel-service-provider.fixture.js';
import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_PROVIDER_ID = 'reload-provider';
export const providerTool = (label: string): string => `reload_provider_${label}`;

export const configSchema = z.strictObject({
  label: z.string(),
  delayMs: z.number().optional(),
});

const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: RELOAD_PROVIDER_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<Greeter>()(GREETER_SERVICE, '1.0.0')],
  consumes: [tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  async apply(handles, config) {
    if (config.delayMs !== undefined) await sleep(config.delayMs);
    handles.tools.register({ ...createEchoTool(config.label), name: providerTool(config.label) });
    return { [GREETER_SERVICE]: { greet: (name: string) => `${config.label} ${name}` } };
  },
});
