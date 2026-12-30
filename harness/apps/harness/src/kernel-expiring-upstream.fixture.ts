import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

export const UPSTREAM_ID = 'expiring-upstream';
export const UPSTREAM_SERVICE = 'expiringUpstream';

export interface Upstream {
  touch(): string;
  /** 回一個函式的方法：宿主把回傳的函式當成要收的東西。 */
  hold(): () => void;
}

export const configSchema = z.strictObject({ tag: z.string() });

export const manifest = defineManifestV2({
  id: UPSTREAM_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<Upstream>()(UPSTREAM_SERVICE, '1.0.0')],
  consumes: [],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export const { apply } = definePluginV2({
  manifest,
  apply: (_handles, { tag }) => ({
    [UPSTREAM_SERVICE]: { touch: () => tag, hold: () => () => undefined },
  }),
});
