/**
 * 只在測試用的 `v2` 插件：佈好停點後，下一次 `apply` 停住、放行後拋錯，讓整次提交被退回。
 *
 * @module
 */

import { defineManifestV2 } from '@nexus/sdk/v2';
import { z } from 'zod';

export const RELOAD_BAD_ID = 'reload-bad';

export const configSchema = z.strictObject({});

export const manifest = defineManifestV2({
  id: RELOAD_BAD_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

let armed: Promise<void> | undefined;

export function failNextApply(): { release(): void } {
  let release!: () => void;
  armed = new Promise<void>((resolve) => (release = resolve));
  return { release };
}

export async function apply() {
  const held = armed;
  armed = undefined;
  if (held === undefined) return;
  await held;
  throw new Error('掛上時拋錯');
}
