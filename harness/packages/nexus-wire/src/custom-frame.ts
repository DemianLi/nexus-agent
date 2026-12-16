/**
 * 下行 `custom` frame 的**名字→酬載表**的型別（[#685](https://github.com/DemianLi/nexus-agent/issues/685)）。
 *
 * `custom` 這個 channel 上只走 pump 從日誌合成的 domain 事件（見 `protocol.ts` 的 `WIRE_CHANNELS`），`data` 是
 * `{ name, payload }`。
 *
 * @module
 */

import type { z } from 'zod';

import type { CUSTOM_FRAME_PAYLOAD_SCHEMAS } from './custom-frame-schema.js';

type Schemas = typeof CUSTOM_FRAME_PAYLOAD_SCHEMAS;

export type CustomFramePayloads = { readonly [K in keyof Schemas]: z.infer<Schemas[K]> };

/** 表上的名字。 */
export type CustomFrameName = keyof CustomFramePayloads;

/** 一顆 `custom` frame 的 `data`：表上的一個名字配上它那一格的酬載。 */
export type CustomFrameData = {
  readonly [K in CustomFrameName]: { readonly name: K; readonly payload: CustomFramePayloads[K] };
}[CustomFrameName];
