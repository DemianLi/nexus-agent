/**
 * 只在測試用的 `v2` 插件：依賴 `kernelGreeter`，提供者的 `label` 是 {@link BAD_LABEL} 時每一次都掛失敗。
 *
 * @module
 */

import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import { z } from 'zod';

import type { Greeter } from './kernel-service-provider.fixture.js';

export const RELOAD_PICKY_ID = 'reload-picky';
export const BAD_LABEL = 'bad';

export const configSchema = z.strictObject({});

const greeter = defineHandle<Greeter>()('kernelGreeter', '^1.0.0');

export const manifest = defineManifestV2({
  id: RELOAD_PICKY_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [greeter],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const rejectBadGreeter = (service: Greeter): void => {
  if (service.greet('').startsWith(BAD_LABEL)) throw new Error('提供者給的是壞的');
};

export const { apply } = definePluginV2({
  manifest,
  apply(handles) {
    rejectBadGreeter(handles.kernelGreeter);
  },
});
