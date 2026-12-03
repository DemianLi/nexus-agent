/**
 * 只在測試用的 `v2` 插件（[#3462](https://github.com/DemianLi/nexus-agent/issues/3462)）：`sessionDurability` 是選配依賴，
 * 每次掛上記下拿到沒有。
 *
 * @module
 */

import { defineHandle, defineManifestV2 } from '@nexus/sdk/v2';
import type { SessionDurabilityService } from '@nexus/session';
import { z } from 'zod';

export const OPTIONAL_DURABILITY_ID = 'optional-durability';

const configSchema = z.strictObject({});

export const manifest = defineManifestV2({
  id: OPTIONAL_DURABILITY_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [
    defineHandle<SessionDurabilityService>()('sessionDurability', '^1.0.0', { optional: true }),
  ],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export function apply(handles: {
  readonly sessionDurability?: SessionDurabilityService;
  readonly log: { info(message: string): void };
}): void {
  handles.log.info(`sessionDurability：${handles.sessionDurability === undefined ? '沒有' : '有'}`);
}
