/**
 * 只在測試用的 `v2` 插件：依賴 `kernelGreeter`，又宣告了擋得住工具的接法（`tools:gateRules`），所以掉了對話不開。
 * 掛失敗的條件同 `kernel-reload-picky.fixture.ts`。
 *
 * @module
 */

import { defineHooks } from '@nexus/sdk';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import { z } from 'zod';

import { rejectBadGreeter } from './kernel-reload-picky.fixture.js';
import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_GUARDED_CONSUMER_ID = 'reload-guarded-consumer';

export const configSchema = z.strictObject({});

const greeter = defineHandle<Greeter>()('kernelGreeter', '^1.0.0');

export const manifest = defineManifestV2({
  id: RELOAD_GUARDED_CONSUMER_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [greeter],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  hooks: defineHooks('tools:gateRules'),
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles) {
    rejectBadGreeter(handles.kernelGreeter);
  },
});
