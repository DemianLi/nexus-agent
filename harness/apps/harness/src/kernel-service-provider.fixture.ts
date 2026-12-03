/**
 * 只在測試用的 `v2` 插件（[#3463](https://github.com/DemianLi/nexus-agent/issues/3463)）：提供兩個服務。`kernelGreeter` 給別的插件與
 * 每條 thread 取用；`messageFeedback` 是宿主取的服務名（`plugin-tree.ts` 的 `HOST_SERVICES`），只借它走宿主那條讀法。
 *
 * @module
 */

import { MESSAGE_FEEDBACK_SERVICE } from '@nexus/core';
import { defineManifestV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

export const SERVICE_PROVIDER_ID = 'service-provider';
export const GREETER_SERVICE = 'kernelGreeter';
export const HOST_READ_SERVICE = MESSAGE_FEEDBACK_SERVICE;

export interface Greeter {
  greet(name: string): string;
}

export const configSchema = z.strictObject({
  /** `true` 讓 `apply` 少回宣告過的 `kernelGreeter`。 */
  omit: z.boolean().default(false),
});

export const manifest = defineManifestV2({
  id: SERVICE_PROVIDER_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [
    defineProvide<Greeter>()(GREETER_SERVICE, '1.0.0'),
    defineProvide<{ readonly from: string }>()(HOST_READ_SERVICE, '2.0.0'),
  ],
  consumes: [],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export function apply(_handles: unknown, config: z.output<typeof configSchema>) {
  let calls = 0;
  const greeter: Greeter = {
    greet: (name) => `你好，${name}（第 ${String(++calls)} 次）`,
  };
  const feedback = Object.freeze({ from: SERVICE_PROVIDER_ID });
  return config.omit
    ? ({ [HOST_READ_SERVICE]: feedback } as never)
    : { [GREETER_SERVICE]: greeter, [HOST_READ_SERVICE]: feedback };
}
