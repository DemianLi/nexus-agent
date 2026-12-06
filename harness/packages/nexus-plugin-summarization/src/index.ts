/**
 * `@nexus/plugin-summarization`——摘要的門檻與去向。
 *
 * 它只做一件事：驗設定，把正規化後的摘要設定提供成宿主取的 `summarization` 服務（`HOST_SERVICES`，`plugin-host.ts`），
 * 由 `foldRegistry` 讀。摘要器不在這裡建：位置與逐 agent 的建構由 fold 決定，這是登記過的偏離（載體是插件，語意沒有偏）。
 *
 * **驗在 `apply`、只驗一次**：跨欄位規則住在 `resolveSummarizationSettings` 裡，壞值讓這一列在載入期掉了。
 *
 * @module
 */

import {
  summarizationConfigSchema,
  resolveSummarizationSettings,
  SUMMARIZATION_SERVICE,
} from '@nexus/core-settings';
import type { SummarizationSettings } from '@nexus/core-settings';
import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';

export const Config = summarizationConfigSchema;

const provided = defineProvide<SummarizationSettings>()(SUMMARIZATION_SERVICE, '1.0.0');

export const manifest = defineManifestV2({
  id: 'summarization',
  version: '0.1.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [provided],
  consumes: [],
  config: Config,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

export const plugin = definePluginV2({
  manifest,
  apply(_handles, config) {
    return { [SUMMARIZATION_SERVICE]: resolveSummarizationSettings(config) };
  },
});

export const apply = plugin.apply;
