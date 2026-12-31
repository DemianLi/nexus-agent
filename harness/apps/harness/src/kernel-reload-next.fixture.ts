/**
 * 只在測試用的 `v2` 插件：提供 `kernelGreeter` 的下一個主版本，只收 `^1.0.0` 的列綁不上。
 *
 * @module
 */

import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

import { GREETER_SERVICE } from './kernel-service-provider.fixture.js';
import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_NEXT_ID = 'reload-next';

export const configSchema = z.strictObject({});

export const manifest = defineManifestV2({
  id: RELOAD_NEXT_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<Greeter>()(GREETER_SERVICE, '2.0.0')],
  consumes: [],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply() {
    return { [GREETER_SERVICE]: { greet: (name: string) => `next ${name}` } };
  },
});
