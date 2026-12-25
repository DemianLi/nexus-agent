/**
 * 只在測試用的 `v2` 插件：提供宿主取的 `messageFeedback`，版本宿主不收。沒宣告任何 `hooks`，掉了對話照開。
 *
 * @module
 */

import { MESSAGE_FEEDBACK_SERVICE } from '@nexus/core';
import { defineManifestV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

export const RELOAD_HOSTVER_ID = 'reload-hostver';

export const manifest = defineManifestV2({
  id: RELOAD_HOSTVER_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<object>()(MESSAGE_FEEDBACK_SERVICE, '99.0.0')],
  consumes: [],
  config: z.strictObject({}),
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export function apply() {
  return { [MESSAGE_FEEDBACK_SERVICE]: {} };
}
