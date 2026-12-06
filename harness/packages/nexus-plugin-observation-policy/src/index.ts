/**
 * `@nexus/plugin-observation-policy`——「先讀後改」觀察策略的開關。
 *
 * **沒有設定**：這一列唯一的作用是「在場、可以被 `disabled`」，`apply` 只提供一個在場標記。
 * 真正的策略（`observation.ts`）留在 `@nexus/core`，由 `foldRegistry` 依 `registry.disabledEntries` 裡有沒有 `observation-policy` 決定掛不掛
 * （鍵是插件的 `manifest.id`，不是列 id，所以 `--patch` 改列 id 不影響）。
 *
 * @module
 */

import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import { z } from 'zod';

/** 這個插件的設定：沒有。`strictObject` 是 manifest 的規定，寫了 `config` 會讓這一列掉在 `config` 那一步。 */
export const Config = z.strictObject({});

/**
 * 在場標記。**宿主不讀它**：掛不掛策略由 `registry.disabledEntries` 決定（三態裡「這次組裝沒有經過部署設定層」要照預設開著，
 * 只有「有沒有被明著關掉」分得出來，而那件事標記答不了）。有這個標記是因為新一致性套件靠「掛上之後活資源變多」量卸載，
 * 一顆什麼都不登記、不提供的插件量不到（`kernel-conformance.ts` 的 `unload`、`stale` 兩格）。
 */
export interface ObservationPolicyMarker {
  readonly id: 'observation-policy';
}

const marker = defineProvide<ObservationPolicyMarker>()('observationPolicy', '1.0.0');

export const manifest = defineManifestV2({
  id: 'observation-policy',
  version: '0.1.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [marker],
  consumes: [],
  config: Config,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

export const plugin = definePluginV2({
  manifest,
  apply() {
    return { observationPolicy: { id: 'observation-policy' as const } };
  },
});

export const apply = plugin.apply;
