/**
 * `@nexus/plugin-token-meter`——把會話日誌折成**逐輪、逐會話的用量**，經 #1026 的投影通道送到 web 的觀測分頁
 * （[#1028](https://github.com/DemianLi/nexus-agent/issues/1028)，地圖 [#1015](https://github.com/DemianLi/nexus-agent/issues/1015)）。
 *
 * 它註冊一個投影單元，**什麼都不寫進日誌、不碰模型、不進圖**，也**不另造總帳**：root 的 token 總帳（`token-usage` 投影）與會話統計
 * （`session-stats` 投影，宿主註冊）照舊，這個單元在它們之上補逐輪與子代理，並由測試釘住兩邊對得上。折疊與口徑見 {@link ./fold.ts}，線上的形狀與每個欄位的口徑見
 * `@nexus/wire` 的 `token-meter.ts`。
 *
 * ## 形狀
 *
 * - **沒有設定**：`Config` 是空的 `strictObject`。過去這一列寫了 `config` 只會在啟動時被當成「寫了沒作用」警告；現在寫了
 *   未知欄位會讓這一列在 `config` 那一步掉了（登記的偏離，理由同 `echo`：未知欄位讓載入失敗）。
 *
 * 舊的 `NexusPlugin` 外殼（`createTokenMeterPlugin`）不在這裡：它是測試夾具，住在 `harness/apps/harness` 的
 * `token-meter.fixture.ts`，包同一個 {@link tokenMeterUnit}，讓單元只有一個出處。
 *
 * @module
 */

import type { ProjectionRegistry } from '@nexus/projections';
import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import { z } from 'zod';

import { tokenMeterUnit } from './fold.js';

export { applyTokenMeter, initialTokenMeter, tokenMeterUnit, viewTokenMeter } from './fold.js';
export type { TokenMeterState } from './fold.js';

export type TokenMeterProjectionsHandle = Pick<ProjectionRegistry, 'register'>;

const projections = defineHandle<TokenMeterProjectionsHandle>()('projections', '^1.0.0');

/**
 * 這個插件的設定：沒有。`strictObject` 不是隨手選的：manifest 的 `config` 必須是 `strictObject`，未知欄位讓載入失敗是
 * 登記過的偏離，理由見 `@nexus/core` 的 `plugin.ts` 檔頭。
 */
export const Config = z.strictObject({});

export const manifest = defineManifestV2({
  id: 'token-meter',
  version: '0.1.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [],
  consumes: [projections],
  config: Config,
  // 換程式碼要重啟行程；沒有設定可改，所以 config 那一格只是照規範填（#1405、決議 §3-2 第 6 條）。
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

export const plugin = definePluginV2({
  manifest,
  apply(handles, _config, signal) {
    if (signal.aborted) return;
    handles.projections.register(tokenMeterUnit);
  },
});

export const apply = plugin.apply;
