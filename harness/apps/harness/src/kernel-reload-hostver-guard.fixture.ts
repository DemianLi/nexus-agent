/**
 * 只在測試用的 `v2` 插件：同 `kernel-reload-hostver.fixture.ts`，但宣告了擋工具接法，掉了對話不開。
 *
 * @module
 */

import { MESSAGE_FEEDBACK_SERVICE } from '@nexus/core';
import { defineHooks } from '@nexus/sdk';
import { defineManifestV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

export const RELOAD_HOSTVER_GUARD_ID = 'reload-hostver-guard';

export const manifest = defineManifestV2({
  id: RELOAD_HOSTVER_GUARD_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<object>()(MESSAGE_FEEDBACK_SERVICE, '99.0.0')],
  consumes: [],
  config: z.strictObject({}),
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  hooks: defineHooks('tools:gate'),
  contract: 'v2',
});

export { apply } from './kernel-reload-hostver.fixture.js';
