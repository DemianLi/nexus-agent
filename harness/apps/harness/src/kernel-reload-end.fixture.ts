/**
 * 只在測試用的 `v2` 插件：依賴 `kernelRelay`，隔一層的提供者是壞的就每一次都掛失敗。登記一個固定名字的工具。
 *
 * @module
 */

import { createEchoTool } from '@nexus/plugin-echo';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';
import { z } from 'zod';

import { rejectBadGreeter } from './kernel-reload-picky.fixture.js';
import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_END_ID = 'reload-end';
export const RELOAD_END_TOOL = 'reload_end';

export const configSchema = z.strictObject({});

const relay = defineHandle<Greeter>()('kernelRelay', '^1.0.0');
const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: RELOAD_END_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [relay, tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles) {
    rejectBadGreeter(handles.kernelRelay);
    handles.tools.register({ ...createEchoTool('end'), name: RELOAD_END_TOOL });
  },
});
