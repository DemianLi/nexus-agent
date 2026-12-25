/**
 * 只在測試用的 `v2` 插件：掉法同 `kernel-reload-thread.fixture.ts`，但宣告了只在組 thread 時登記的擋工具接法
 * （`thread:tools/execute`），掉了對話不開。
 *
 * @module
 */

import { defineHooks } from '@nexus/sdk';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type { ToolRegistry } from '@nexus/tools';

import { applyThreadProbe, configSchema } from './kernel-reload-thread.fixture.js';

export const RELOAD_THREAD_GUARD_ID = 'reload-thread-guard';

const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: RELOAD_THREAD_GUARD_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  hooks: defineHooks('thread:tools/execute'),
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles, config) {
    applyThreadProbe(handles.tools, config);
  },
});
