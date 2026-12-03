/**
 * 只在測試用的 `v2` 插件（[#3463](https://github.com/DemianLi/nexus-agent/issues/3463)）：取用 `kernelGreeter`，掛上時叫一次，
 * 把拿到的 handle 留在 {@link handles} 給測試在提供者卸載之後再叫。
 *
 * @module
 */

import { defineHandle, defineManifestV2 } from '@nexus/sdk/v2';
import { z } from 'zod';

import type { Greeter } from './kernel-service-provider.fixture.js';

export const SERVICE_CONSUMER_ID = 'service-consumer';

export const configSchema = z.strictObject({});

export const manifest = defineManifestV2({
  id: SERVICE_CONSUMER_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [defineHandle<Greeter>()('kernelGreeter', '^1.0.0')],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

/** 每次 `apply` 拿到的 handle，照先後。 */
export const handles: Greeter[] = [];

export function apply(given: {
  readonly kernelGreeter: Greeter;
  readonly log: { info(message: string): void };
}): void {
  handles.push(given.kernelGreeter);
  given.log.info(given.kernelGreeter.greet('消費者'));
}
