/**
 * 只在測試用的 `v2` 插件：提供收回停點。
 *
 * @module
 */

import { defineManifestV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

export const RELOAD_STALL_ID = 'reload-stall';
export const RELOAD_STALL_SERVICE = 'kernelReloadStall';

export type StallMode = 'none' | 'hold' | 'never' | 'throw';

export interface ReloadStall {
  disposer(mode: StallMode): () => Promise<void>;
}

export const configSchema = z.strictObject({});

export const manifest = defineManifestV2({
  id: RELOAD_STALL_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [defineProvide<ReloadStall>()(RELOAD_STALL_SERVICE, '1.0.0')],
  consumes: [],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

export function armStall(): { readonly reached: Promise<void>; release(): void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  armed = { reach, gate };
  return { reached, release };
}

let armed: { reach: () => void; gate: Promise<void> } | undefined;

export function apply() {
  const stall: ReloadStall = {
    disposer: (mode) => async () => {
      if (mode === 'throw') throw new Error('收回時拋錯');
      if (mode === 'never') await new Promise<never>(() => undefined);
      if (mode === 'hold') {
        armed?.reach();
        await armed?.gate;
      }
    },
  };
  return { [RELOAD_STALL_SERVICE]: stall };
}
