/**
 * `@nexus/plugin-tool-result-pruner`——工具結果剪刀的預算。
 *
 * 它只做一件事：驗設定，把正規化後的預算提供成宿主取的 `toolResultPruning` 服務（`HOST_SERVICES`，`plugin-host.ts`），
 * 由 `foldRegistry` 讀。剪刀不在這裡建：位置與逐 agent 的建構由 fold 決定，這是登記過的偏離（載體是插件，語意沒有偏）。
 *
 * **驗在 `apply`、只驗一次**：跨欄位規則住在 `assertToolResultPruneConfig` 裡，壞值讓這一列在載入期掉了。
 *
 * @module
 */

import {
  toolResultPrunerConfigSchema,
  assertToolResultPruneConfig,
  TOOL_RESULT_PRUNE_SERVICE,
} from '@nexus/core-settings';
import type { ToolResultPruneConfig } from '@nexus/core-settings';
import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';

export const Config = toolResultPrunerConfigSchema;

const provided = defineProvide<ToolResultPruneConfig>()(TOOL_RESULT_PRUNE_SERVICE, '1.0.0');

export const manifest = defineManifestV2({
  id: 'tool-result-pruner',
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
    return { [TOOL_RESULT_PRUNE_SERVICE]: assertToolResultPruneConfig(config) };
  },
});

export const apply = plugin.apply;
