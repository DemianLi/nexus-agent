/**
 * 只在測試用的 `v2` 插件：同時依賴 `kernelRelay` 與 `kernelSecond`，後者是壞的就掛失敗。
 *
 * @module
 */

import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import { z } from 'zod';

import { rejectBadGreeter } from './kernel-reload-picky.fixture.js';
import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_BOTH_ID = 'reload-both';

export const configSchema = z.strictObject({});

const relay = defineHandle<Greeter>()('kernelRelay', '^1.0.0');
const second = defineHandle<Greeter>()('kernelSecond', '^1.0.0');

export const manifest = defineManifestV2({
  id: RELOAD_BOTH_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [relay, second],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles) {
    rejectBadGreeter(handles.kernelSecond);
  },
});
