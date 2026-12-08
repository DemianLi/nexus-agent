/**
 * 組裝根向清單上的**模型供應端**那幾列要模型：`live-model`（`@nexus/plugin-model-live`）與腳本列（`@nexus/plugin-model-script`）。
 *
 * 那幾列在樹上提供 `model.provider@1`（建 `ModelPort` 的工廠），live 另提供 `model.catalog@1`（型錄）。宿主在組 thread 的臨界區裡取
 * （`plugin-host.ts` 的 `assignModelServices`），綁在清單的那一列上（`plugin-config.ts` 的 `modelRowOf`）；這裡照列找出來、交宿主的建構函式。
 *
 * ## 過渡：`ModelPort` 當 `BaseChatModel` 用
 *
 * loop 還收 `BaseChatModel`，而現有的實作（`GuardedChatOpenAI` 那一疊、`ScriptedChatModel`）同時是 `BaseChatModel` 與 `ModelPort`。
 * 所以供應端交出 `ModelPort` 之後，宿主確認它也是 `BaseChatModel` 才交給組裝（{@link asChatModel}）。等 #3351 剩下的部分讓 loop 改吃
 * `ModelPort`，這一步拿掉。
 *
 * @module
 */

import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { PluginEntry } from '@nexus/core';
import type { ModelPort } from '@nexus/model';
import { LIVE_MODEL_ID } from '@nexus/model';
import type { LiveModelCatalog, LiveModelProvider } from '@nexus/plugin-model-live';
import { SCRIPT_MODEL_ID } from '@nexus/model';
import type { ScriptModelProvider } from '@nexus/plugin-model-script';

import type { CredentialService } from './credentials.js';
import { createLiveModel } from './live-model.js';
import type { LiveModelPurpose } from './live-model.js';
import { modelRowOf } from './plugin-config.js';
import { ScriptedChatModel } from './scripted-model.js';

/**
 * 供應端交出的模型，確認也是 `BaseChatModel` 才交給組裝，見檔頭「過渡」。
 *
 * @param port - 供應端 `create` 回的那一顆。
 * @param row - 那一列的 id，進訊息。
 * @returns 同一顆，型別收窄。
 * @throws 那一顆不是 `BaseChatModel`。
 */
export function asChatModel(port: ModelPort, row: string): BaseChatModel {
  if (port instanceof BaseChatModel) return port;
  throw new Error(
    `${row} 交出的模型不是 BaseChatModel：loop 還收 BaseChatModel，改吃 ModelPort 之前只接得了兩者都是的實作`,
  );
}

/** `live-model` 那一列的建構選項，原樣交給 `createLiveModel`。 */
export interface LiveModelBuild {
  readonly purpose?: LiveModelPurpose;
  readonly credentials?: CredentialService | undefined;
  readonly overrides?: Parameters<typeof createLiveModel>[3];
}

/** 帶 `--live` 時的模型來源：`live-model` 那一列的兩個服務。 */
export interface LiveModelSource {
  /** 那一列在清單上的 id。 */
  readonly row: string;
  /** `model.catalog@1`：預設模型與整份型錄。 */
  readonly catalog: LiveModelCatalog;
  /** 經 `model.provider@1` 建一顆。`modelId` 省略即那一列的預設模型。 */
  create(options?: LiveModelBuild & { readonly modelId?: string }): BaseChatModel;
}

/**
 * 帶 `--live` 時的模型來源。
 *
 * @param plugins - 這一次解析好的條目清單。
 * @returns `live-model` 那一列（manifest id `live-model`、啟用著）的兩個服務。
 * @throws 清單上沒有啟用的那一列，或它沒有提供那兩個服務：沒有 live 供應端，訊息指名那一列。
 */
export function liveModelSourceOf(plugins: readonly PluginEntry[]): LiveModelSource {
  const entry = plugins.find(
    (candidate) =>
      candidate.disabled !== true && modelRowOf(candidate)?.manifestId === LIVE_MODEL_ID,
  );
  const services = entry === undefined ? undefined : modelRowOf(entry)?.services;
  if (entry === undefined || services?.provider === undefined || services.catalog === undefined) {
    throw new Error(
      `帶了 --live，清單上卻沒有啟用的 ${LIVE_MODEL_ID} 那一列（@nexus/plugin-model-live）或它沒有提供 model.provider、model.catalog：` +
        '沒有 live 供應端。把那一列加回來或拿掉它的 disabled',
    );
  }
  return liveModelSource(entry.id ?? LIVE_MODEL_ID, {
    provider: services.provider as LiveModelProvider,
    catalog: services.catalog as LiveModelCatalog,
  });
}

/**
 * 把 `live-model` 那一列的兩個服務包成 {@link LiveModelSource}。組裝根經 {@link liveModelSourceOf} 用它；
 * 測試直接拿插件的 `liveModelServices(config)` 來包，不必搭一棵樹。
 *
 * @param row - 那一列的 id，進訊息。
 * @param services - 那一列的 `model.provider@1` 與 `model.catalog@1`。
 */
export function liveModelSource(
  row: string,
  services: { readonly provider: LiveModelProvider; readonly catalog: LiveModelCatalog },
): LiveModelSource {
  const { provider } = services;
  return {
    row,
    catalog: services.catalog,
    create(options = {}) {
      const { modelId, ...extra } = options;
      const port = provider.create<LiveModelBuild>({
        ...(modelId !== undefined && { modelId }),
        build: (config, built) =>
          createLiveModel(config, built.purpose, built.credentials, built.overrides),
        extra,
      });
      return asChatModel(port, row);
    },
  };
}

/**
 * 腳本列（manifest id `cli-script`）建一顆模型。
 *
 * @param entry - 清單上那一列，已經確認啟用著。
 * @returns 那一列的腳本建出來的 `ScriptedChatModel`；那一列不是腳本供應端就是 `undefined`。
 */
export function scriptedModelOf(entry: PluginEntry): BaseChatModel | undefined {
  const row = modelRowOf(entry);
  if (row?.manifestId !== SCRIPT_MODEL_ID || row.services.provider === undefined) return undefined;
  const port = (row.services.provider as ScriptModelProvider).create({
    build: (turns) => new ScriptedChatModel({ turns }),
  });
  return asChatModel(port, entry.id ?? SCRIPT_MODEL_ID);
}
