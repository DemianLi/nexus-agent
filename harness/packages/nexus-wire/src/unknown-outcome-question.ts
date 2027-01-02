/**
 * 「上一次的結果不明」那一種提問的形狀（[#4801](https://github.com/DemianLi/nexus-agent/issues/4801)）：`input.requested` 酬載的
 * `kind: 'unknown_outcome'`。回覆那一側（型別、解析、`interrupt_already_answered`）在 `unknown-outcome.ts`。
 *
 * 宣告寫成吃物件工廠的函式，同 `channel-schema.ts`：同一份產出嚴格與寬鬆兩份。
 *
 * @module
 */

import { z } from 'zod';

import { UNKNOWN_OUTCOME_KIND } from './unknown-outcome.js';

export function unknownOutcomePayloadSchema(object: typeof z.strictObject) {
  const call = {
    log: z.string(),
    seq: z.number().int().nonnegative(),
    callId: z.string(),
    tool: z.string(),
    arguments: z.string(),
    /** 參數太長被截短。 */
    argumentsTruncated: z.boolean().optional(),
  };
  const item = z.union([
    object({
      ...call,
      /** 毫秒時間戳。 */
      time: z.number().int().min(0).max(8.64e15),
      /** 錯誤碼；沒有這一格就是沒有結果。 */
      code: z.string().optional(),
      /** 哪個子代理做的；主對話自己的沒有。 */
      agent: z.string().optional(),
      unreadable: z.literal(false).optional(),
    }),
    // 這一份紀錄讀不到：只知道是哪一份、哪個子代理。
    object({
      log: z.string(),
      seq: z.literal(0),
      agent: z.string().optional(),
      unreadable: z.literal(true),
    }),
  ]);
  return object({
    kind: z.literal(UNKNOWN_OUTCOME_KIND),
    /** Rust 發的問題編號。 */
    question: z.string(),
    current: object(call),
    items: z
      .array(item)
      .min(1)
      // `log` 加 `seq` 是編號，重複的話回覆對不回是哪一筆。
      .refine(
        (items) =>
          new Set(items.map((each) => JSON.stringify([each.log, each.seq]))).size === items.length,
        '編號重複',
      )
      .readonly(),
  });
}

const loosePayload = unknownOutcomePayloadSchema(z.object as unknown as typeof z.strictObject);

/** 寬鬆地讀一份酬載：多的欄位剝掉，欄位不合回 `undefined`。給前台的欄位白名單用。 */
export function readUnknownOutcomePayload(value: unknown): UnknownOutcomePayload | undefined {
  return loosePayload.safeParse(value).data;
}

export type UnknownOutcomePayload = z.infer<ReturnType<typeof unknownOutcomePayloadSchema>>;
export type UnknownOutcomeCurrent = UnknownOutcomePayload['current'];
export type UnknownOutcomeItem = UnknownOutcomePayload['items'][number];
