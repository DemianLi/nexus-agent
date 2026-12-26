/**
 * 只在測試用的 `v2` 插件：宣告了擋得住工具的接法（`tools:gateRules`），照 `label` 登記工具。裝不上時對話不開。
 *
 * @module
 */

import { createEchoTool } from '@nexus/plugin-echo';
import { defineHooks } from '@nexus/sdk';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

export const RELOAD_GUARD_ID = 'reload-guard';

export const configSchema = z.strictObject({ label: z.string() });

const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: RELOAD_GUARD_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  hooks: defineHooks('tools:gateRules'),
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles, config) {
    handles.tools.register({
      ...createEchoTool(config.label),
      name: `reload_tool_${config.label}`,
    });
  },
});
