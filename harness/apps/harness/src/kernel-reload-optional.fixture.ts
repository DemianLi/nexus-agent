/**
 * 只在測試用的 `v2` 插件：選配依賴 `kernelGreeter`。沒拿到時掛得上，拿到了就拋：新加的列跟提供者同一次換上時，
 * 它先不帶依賴掛一次，切換之後帶著依賴掛第二次。
 *
 * @module
 */

import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import { z } from 'zod';

import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_OPTIONAL_ID = 'reload-optional';

export const configSchema = z.strictObject({});

const greeter = defineHandle<Greeter>()('kernelGreeter', '^1.0.0', { optional: true });

export const manifest = defineManifestV2({
  id: RELOAD_OPTIONAL_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [greeter],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles) {
    if (handles.kernelGreeter !== undefined) throw new Error('第二次掛上時壞了');
  },
});
