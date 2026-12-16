/**
 * 下行 `custom` frame 的**名字→酬載表**的型別（[#685](https://github.com/DemianLi/nexus-agent/issues/685)、
 * [#4167](https://github.com/DemianLi/nexus-agent/issues/4167)）。
 *
 * `custom` 這個 channel 上只走 pump 從日誌合成的 domain 事件（見 `protocol.ts` 的 `WIRE_CHANNELS`），`data` 是
 * `{ name, payload }`。哪些名字、各帶什麼酬載，**只宣告在 `custom-frame-schema.ts` 那張 zod 表上**，這裡用 `z.infer` 導出型別：
 * 生產端（harness 的即時與歷史兩條路）只收 {@link CustomFrameData}，讀的一端（`conversation.ts` 的 `reduceCustom`）對
 * {@link CustomFrameName} 窮舉分派。表上多一格而折疊器沒補分支，`@nexus/wire` 當場編不過；生產端送一個表上沒有的名字、或酬載形狀不對，
 * harness 當場編不過。web 在入口照同一張表驗（`wire-parse.ts` 的 `readChannelFrame`）。
 *
 * ## 照 dsh
 *
 * dsh 的投影值有一張可宣告合併的表 `SessionProjectionMap`，各領域套件合進自己的 key
 * （`packages/session/session-projection/src/types.ts:17`），生產端與讀的一端用同一張表定型。這裡的表同樣兩端共用，但**不用宣告合併**：
 * 出處是一份 zod 宣告，執行期驗證要拿得到每一格的 schema，散在各檔合併的 interface 拿不到。
 *
 * **窮舉是 dsh 沒有的額外防線**：dsh 逐 key 讀，我們只有一個折疊器把所有名字分派出去，所以在那裡加一道
 * 編譯期的「每一格都有人接」。
 *
 * @module
 */

import type { z } from 'zod';

import type { CUSTOM_FRAME_PAYLOAD_SCHEMAS } from './custom-frame-schema.js';

type Schemas = typeof CUSTOM_FRAME_PAYLOAD_SCHEMAS;

/** 名字→酬載，由 `custom-frame-schema.ts` 的宣告導出。 */
export type CustomFramePayloads = { readonly [K in keyof Schemas]: z.infer<Schemas[K]> };

/** 表上的名字。 */
export type CustomFrameName = keyof CustomFramePayloads;

/** 一顆 `custom` frame 的 `data`：表上的一個名字配上它那一格的酬載。 */
export type CustomFrameData = {
  readonly [K in CustomFrameName]: { readonly name: K; readonly payload: CustomFramePayloads[K] };
}[CustomFrameName];
