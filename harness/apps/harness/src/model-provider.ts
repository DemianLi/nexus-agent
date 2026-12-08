/**
 * **模型供應端由清單上的列選**。
 *
 * 形狀：模型的選擇是一列（`agent-default-model`，底座設定），供應端各是一列插件：`live-model`（`@nexus/plugin-model-live`）與
 * 腳本列（`@nexus/plugin-model-script`）。供應端在樹上提供 `model.provider@1`，宿主照選擇列指的列 id 取那一列的服務建模型
 * （`model-rows.ts`）。
 *
 * ## 組裝點要先有模型
 *
 * 我們的組裝點在 `loadPlugins` **之前**就要有模型：`createNexusAgent` 一開頭用它算系統提示詞裡的型號標籤。所以模型不從 fold 後的
 * 註冊表拿，從清單上那一列在組 thread 的臨界區裡取到的服務拿（`plugin-host.ts` 的 `assignModelServices`）。
 *
 * ## 過渡：一顆舊形式的供應端
 *
 * `replay-model`（`#settings/replay-model`，只有錄製／重放快照用，不在出貨清單上）還是舊形式：只講設定的列外加 {@link ModelProviderPlugin.createModel}。
 * {@link resolveDefaultModel} 兩種都收；它改成插件時這一格拿掉。
 *
 * ## `--live` 仍是進 live 的唯一閘門
 *
 * 帶了 `--live` 時走 `live-model`，**不看選擇列**。這是啟動順序推出來的：`runCli` 與 `runServe` 在載入清單**之前**
 * 就依 `--live` 讀 `.env`、裝代理，選擇列若能把人帶進 live，就會在沒走過那一段的情況下拿不到 key。
 * 選擇列只在沒帶 `--live` 時，於行程內的供應端（腳本、重放）之間選。
 *
 * ## 出貨的 `cli-script` 是清單上的一列
 *
 * 出貨的預設供應端是 `cordis.yml` 上 id 為 `cli-script` 的那一列（`@nexus/plugin-model-script`），腳本就是它的 config：
 * `--dump-config` 看得到假模型，組裝讀的和印出來的是同一份資料。選擇列的預設值
 * {@link SHIPPED_PROVIDER} 指它。拿 patch 把那一列關掉或刪掉、選擇列卻沒改，就是載入期的明確錯誤，不會悄悄退回別的腳本。
 * **標題那一顆不從這裡拿**：標題只在帶 `--live` 時掛，假模型的腳本是一格一格吃的，多出來的標題呼叫會吃掉主回覆的那一格。
 *
 * @module
 */

import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { parseEntryConfig } from '@nexus/core';
import type { NexusPlugin, PluginEntry } from '@nexus/core';

import { scriptedModelOf } from './model-rows.js';
import { defaultModelPlugin } from './settings/default-model.js';
import { startupSetting } from './settings/startup.js';

/** 選擇列的預設值：出貨清單上那一列腳本供應端的 `id`（`cordis.yml` 的 `cli-script`）。 */
export const SHIPPED_PROVIDER = 'cli-script';

/**
 * 舊形式的模型供應端：只講設定的列（`apply` 是空的），外加一支用驗過的設定建出模型的函式。只剩 `replay-model`，見檔頭「過渡」。
 */
export interface ModelProviderPlugin<TConfig = void> extends NexusPlugin<TConfig> {
  readonly createModel: (config: TConfig) => BaseChatModel;
}

function isModelProvider(plugin: NexusPlugin<unknown>): plugin is ModelProviderPlugin<unknown> {
  return typeof (plugin as { createModel?: unknown }).createModel === 'function';
}

/**
 * 沒帶 `--live` 時這一次要用的模型：選擇列指到哪一列供應端就用哪一列。
 *
 * @param plugins - 這一次解析好的條目清單。
 * @returns 選到的供應端建出來的模型。
 * @throws {Error} 選擇列指到的 id 不在清單上、已停用、或那一列不是行程內的供應端；訊息指名選擇列與該 id。
 */
export function resolveDefaultModel(plugins: readonly PluginEntry[]): BaseChatModel {
  const { provider } = startupSetting(plugins, defaultModelPlugin);
  const entry = plugins.find((candidate) => candidate.id === provider);
  if (entry === undefined || entry.disabled === true) {
    throw new Error(
      `agent-default-model 的 provider "${provider}" 在清單上找不到${entry === undefined ? '' : '（那一列被停用了）'}。` +
        `出貨的是 "${SHIPPED_PROVIDER}"（腳本供應端，在 cordis.yml 上）；要換腳本就覆寫那一列的 config.turns。`,
    );
  }
  if (isModelProvider(entry.plugin)) {
    const config = parseEntryConfig(entry, entry.plugin, { id: provider, name: entry.plugin.name });
    return entry.plugin.createModel(config);
  }
  const scripted = scriptedModelOf(entry);
  if (scripted !== undefined) return scripted;
  throw new Error(
    `agent-default-model 的 provider "${provider}" 指到的那一列（${entry.plugin.name}）不是行程內的模型供應端` +
      '（live 的模型只經 --live 進）。',
  );
}
