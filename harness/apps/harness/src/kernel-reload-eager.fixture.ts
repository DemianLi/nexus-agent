/**
 * 只在測試用的 `v2` 插件：選配依賴 `kernelGreeter`、把它轉成 `kernelRelay`；沒帶到就轉出壞的。
 *
 * @module
 */

import { defineHandle, defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

import { BAD_LABEL } from './kernel-reload-picky.fixture.js';
import { RELAY_SERVICE } from './kernel-reload-relay.fixture.js';
import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_EAGER_ID = 'reload-eager';

export const configSchema = z.strictObject({});

const greeter = defineHandle<Greeter>()('kernelGreeter', '^1.0.0', { optional: true });

export const manifest = defineManifestV2({
  id: RELOAD_EAGER_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<Greeter>()(RELAY_SERVICE, '1.0.0')],
  consumes: [greeter],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply(handles) {
    const upstream = handles.kernelGreeter;
    return { [RELAY_SERVICE]: { greet: (name: string) => upstream?.greet(name) ?? BAD_LABEL } };
  },
});
