/**
 * 只在測試用的 `v2` 插件：選配依賴 `kernelGreeter`，提供者在、而且問候語帶 `on` 才登記。第一次 `apply` 可以什麼都不登記，
 * 之後內核用同一個列編號重掛才登記。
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

const greeter = defineHandle<Greeter>()('kernelGreeter', '^1.0.0', { optional: true });
const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: RELOAD_LATE_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [greeter, tools],
  config: z.strictObject({}),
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
