/**
 * 只在測試用的 `v2` 插件：提供 `kernelSecond`，照設定的 `label` 回話。
 *
 * @module
 */

import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_SECOND_ID = 'reload-second';
export const SECOND_SERVICE = 'kernelSecond';

export const configSchema = z.strictObject({ label: z.string() });

export const manifest = defineManifestV2({
  id: RELOAD_SECOND_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<Greeter>()(SECOND_SERVICE, '1.0.0')],
  consumes: [],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(_handles, config) {
    return { [SECOND_SERVICE]: { greet: (name: string) => `${config.label} ${name}` } };
  },
});
