/**
 * `@nexus/plugin-model-live`——真實供應商（OpenAI 相容端點）的模型供應端，清單上 `live-model` 那一列。
 *
 * ## 形狀
 *
 * 具名匯出 `Config`／`manifest`（`contract: 'v2'`）／`plugin`／`apply`。相依只有 `@nexus/sdk` 與定義套件 `@nexus/model`
 * （服務的名字、`ModelPort`、設定的 schema、型錄與出廠值），**沒有一行 `@nexus/core`**（lint 規則擋）。
 * schema 與型錄放在 `@nexus/model`，是因為宿主在起動期也要讀這一列，而宿主不准 import 插件的值。
 *
 * - **`model.provider@1`**：`create(options)` 回一顆 `ModelPort`。這一列綁的是設定與型錄：`options.modelId` 換型錄裡另一顆
 *   （每會話選擇、標題、背景子代理），不在型錄裡就拋，訊息指名 id 與型錄。
 * - **`model.catalog@1`**：預設模型 id 與整份型錄（各顆的窗口、輸出上限、圖片額度、推理等級），**只有資料**，可以過橋。
 *   宿主列給使用者選的清單（wire 的 `model.catalog`）從這一份讀。
 *
 * ## 建模型的實作還在宿主
 *
 * 連線、重試分類、閒置逾時、附件投影、並行閘都在宿主的 `live-model.ts` 與 `*-chat-openai.ts`，它們 import `@nexus/core`。
 * 所以 `create` 收的選項裡有宿主交的建構函式 `build`，插件用綁好的設定呼叫它；`extra`（用途、推理等級、附件、並行閘、憑證）原樣轉交，插件不讀。
 * 實體搬遷等 #3351 剩下的部分拿掉側通道之後再做。
 *
 * 宿主不經 `consumes`（`provider: host`）給建構函式：那種宿主介面是逐條 thread 綁的（組 thread 跑 `threadSource` 時才有），
 * 而模型要在那之前建好，所以由 `create` 的選項帶。
 *
 * ## 關掉這一列
 *
 * 樹上就沒有這兩個服務：帶 `--live` 起不來，訊息指名這一列（宿主的 `startupFailure: 'live'`）；沒帶 `--live` 時沒人用它。
 *
 * @module
 */

import {
  findModelEntry,
  LIVE_MODEL_ID,
  liveModelConfigSchema,
  MODEL_CATALOG_SERVICE,
  MODEL_PROVIDER_SERVICE,
} from '@nexus/model';
import type { LiveModelConfig, ModelCatalog, ModelEntry, ModelPort } from '@nexus/model';
import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';

/** `model.provider@1` 的 `create` 收的選項。 */
export interface LiveModelOptions<TExtra> {
  /** 宿主的建構函式：收綁好的設定與 {@link extra}，回一顆 `ModelPort`。 */
  readonly build: (config: LiveModelConfig, extra: TExtra) => ModelPort;
  /** 型錄裡的哪一顆；省略即這一列的 `modelId`。 */
  readonly modelId?: string;
  /** 轉交給 {@link build} 的其餘選項，插件不讀。 */
  readonly extra: TExtra;
}

/** `live-model` 那一列提供的 `model.provider@1`。 */
export interface LiveModelProvider {
  create<TExtra>(options: LiveModelOptions<TExtra>): ModelPort;
}

/** `live-model` 那一列提供的 `model.catalog@1`。 */
export type LiveModelCatalog = ModelCatalog<ModelEntry>;

/** 設定的 schema，與 {@link manifest}.config 是同一個物件。 */
export const Config = liveModelConfigSchema;

const provider = defineProvide<LiveModelProvider>()(
  MODEL_PROVIDER_SERVICE.name,
  MODEL_PROVIDER_SERVICE.version,
);
const catalog = defineProvide<LiveModelCatalog>()(
  MODEL_CATALOG_SERVICE.name,
  MODEL_CATALOG_SERVICE.version,
);

export const manifest = defineManifestV2({
  id: LIVE_MODEL_ID,
  version: '1.0.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [provider, catalog],
  consumes: [],
  config: liveModelConfigSchema,
  // 宿主在起動期讀這一列建閘、定位金鑰、驗授權清單，所以改設定要重啟。
  reload: { code: 'restart', config: 'restart' },
  capabilities: [],
});

/**
 * 綁好設定的兩個服務。型錄是設定的深拷貝、凍結：服務被別處拿去改，這一列的設定不會跟著變。
 *
 * @param config - 驗過的設定。
 * @returns `model.provider` 與 `model.catalog` 兩格。
 */
export function liveModelServices(config: LiveModelConfig): {
  readonly provider: LiveModelProvider;
  readonly catalog: LiveModelCatalog;
} {
  const models = Object.freeze(config.models.map((entry) => Object.freeze(structuredClone(entry))));
  return {
    provider: {
      create(options) {
        const modelId = options.modelId ?? config.modelId;
        if (findModelEntry(config.models, modelId) === undefined) {
          const known = config.models.map((entry) => entry.id).join('、');
          throw new Error(`模型 "${modelId}" 不在 live-model 的型錄裡（型錄有：${known}）`);
        }
        return options.build(
          modelId === config.modelId ? config : { ...config, modelId },
          options.extra,
        );
      },
    },
    catalog: Object.freeze({ defaultModelId: config.modelId, models }),
  };
}

export const plugin = definePluginV2({
  manifest,
  apply(_handles, config) {
    const services = liveModelServices(config);
    return {
      [MODEL_PROVIDER_SERVICE.name]: services.provider,
      [MODEL_CATALOG_SERVICE.name]: services.catalog,
    };
  },
});

export const apply = plugin.apply;
