import type { ModelPort } from './port.js';

/**
 * 模型供應端插件提供的兩個服務：`model.provider@1`（建 {@link ModelPort} 的工廠）與 `model.catalog@1`（型錄）。
 *
 * 名字與版本寫在這裡，供應端插件與宿主各自 import 同一份，兩邊不會各寫一個字串。
 */
export const MODEL_PROVIDER_SERVICE = { name: 'model.provider', version: '1.0.0' } as const;

/** 型錄服務的名字與版本。只帶資料（可以序列化），所以可以過橋。 */
export const MODEL_CATALOG_SERVICE = { name: 'model.catalog', version: '1.0.0' } as const;

/**
 * `model.provider@1` 的形狀：收逐條 thread 的選項，回一顆 {@link ModelPort}。
 *
 * `TOptions` 由各供應端定：選項裡有宿主交的建構函式（實作還在宿主，插件不 import 它），也有路由、用途、附件、並行閘這些逐條 thread 的東西。
 */
export interface ModelProvider<TOptions> {
  create(options: TOptions): ModelPort;
}

/** `model.catalog@1` 的形狀：預設模型與整份型錄。`TEntry` 是供應端自己的條目形狀。 */
export interface ModelCatalog<TEntry> {
  readonly defaultModelId: string;
  readonly models: readonly TEntry[];
}

/** `live-model` 那一列（`@nexus/plugin-model-live`）的 manifest id，等於清單上的列 id。宿主照它找 `--live` 的供應端。 */
export const LIVE_MODEL_ID = 'live-model';

/** 出貨的腳本列（`@nexus/plugin-model-script`）的 manifest id，等於清單上的列 id。 */
export const SCRIPT_MODEL_ID = 'cli-script';
