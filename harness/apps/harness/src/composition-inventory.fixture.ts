/**
 * 舊契約（Cordis 形狀）的函式插件，只給組合模式缺口清冊的突變用：出貨的插件都已經是 `contract: 'v2'`，清冊掃不到舊契約的目標。
 */

import type { Context } from '@nexus/cordis';
import { defineManifest, injectOf } from '@nexus/sdk';
import { z } from 'zod';

export const name = 'inventory-probe';

export const inject = injectOf();

export const Config = z.strictObject({});

export const manifest = defineManifest({
  id: 'inventory-probe',
  version: '1.0.0',
  owner: '平台團隊',
  provides: [{ token: 'inventoryProbe', version: '1.0.0' }],
  consumes: [],
  config: Config,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

export function apply(ctx: Context, config: z.infer<typeof Config>): void {
  void ctx;
  void config;
}
