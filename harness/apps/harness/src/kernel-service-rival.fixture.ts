/**
 * 只在測試用的 `v2` 插件（[#3463](https://github.com/DemianLi/nexus-agent/issues/3463)）：跟 `service-provider` 提供同名的
 * `kernelGreeter`，測同名只收一個。
 *
 * @module
 */

import { defineManifestV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

import { GREETER_SERVICE } from './kernel-service-provider.fixture.js';
import type { Greeter } from './kernel-service-provider.fixture.js';

export const SERVICE_RIVAL_ID = 'service-rival';

export const configSchema = z.strictObject({});

export const manifest = defineManifestV2({
  id: SERVICE_RIVAL_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<Greeter>()(GREETER_SERVICE, '1.0.0')],
  consumes: [],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export function apply() {
  return { [GREETER_SERVICE]: { greet: () => '我是後來的' } };
}
