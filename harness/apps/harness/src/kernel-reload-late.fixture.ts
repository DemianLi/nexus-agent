/**
 * 只在測試用的 `v2` 插件：選配依賴 `kernelGreeter`，拿到而且它說 `on` 開頭才登記工具；否則掛得好好的、什麼都不登記。
 * 宣告了擋得住工具的接法。
 *
 * @module
 */

import { createEchoTool } from '@nexus/plugin-echo';
import { defineHooks } from '@nexus/sdk';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_LATE_ID = 'reload-late';
export const RELOAD_LATE_TOOL = 'reload_late';

export const configSchema = z.strictObject({});

const greeter = defineHandle<Greeter>()('kernelGreeter', '^1.0.0', { optional: true });
const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: RELOAD_LATE_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [greeter, tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  hooks: defineHooks('tools:gateRules'),
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles) {
    if (handles.kernelGreeter?.greet('').startsWith('on') !== true) return;
    handles.tools.register({ ...createEchoTool('late'), name: RELOAD_LATE_TOOL });
  },
});
