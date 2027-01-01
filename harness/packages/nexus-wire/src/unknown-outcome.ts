/**
 * 回答「結果不明」的問題：`input.respond` 的一種 `response`，與已經有人答了的錯誤碼。提問那一邊的形狀不在這裡。
 *
 * 一次送出整張清單每一筆的選擇，不逐筆送。第一份到的算數，別的答案晚到拿到 {@link INTERRUPT_ALREADY_ANSWERED}。
 *
 * @module
 */

import { z } from 'zod';

/** 這種 `response` 的 `kind`。 */
export const UNKNOWN_OUTCOME_KIND = 'unknown_outcome';

/** `done` 是已經完成，`redo` 是再做一次，`stop` 是停在這裡。 */
export const UNKNOWN_OUTCOME_CHOICES = ['done', 'redo', 'stop'] as const;

export type UnknownOutcomeChoice = (typeof UNKNOWN_OUTCOME_CHOICES)[number];

/**
 * 已經有人答了：別的答案先到，或這是算數的那一份重送、而那顆中斷已經不在了。錯誤回應多帶 `choices`：算數的那一份的選擇，跟這次送出的 `answers` 同順序。
 * 只表示已經有人答了，不表示那個選擇已經生效。
 */
export const INTERRUPT_ALREADY_ANSWERED = 'interrupt_already_answered';

/** `log` 加 `seq` 認清單上的一筆。 */
const UnknownOutcomeAnswerSchema = z
  .strictObject({
    log: z.string(),
    seq: z.int().min(0),
    choice: z.enum(UNKNOWN_OUTCOME_CHOICES),
  })
  .readonly();

export type UnknownOutcomeAnswer = z.infer<typeof UnknownOutcomeAnswerSchema>;

/** 遇到第一個不合的就停：客戶端送得來很多筆，逐筆各留一個錯誤會佔住事件迴圈。 */
function listOf<T>(accepts: (item: unknown) => boolean, min: number): z.ZodType<readonly T[]> {
  return z.custom<readonly T[]>(
    (value) => Array.isArray(value) && value.length >= min && value.every(accepts),
  );
}

/** 每一層都不收沒宣告的鍵。`question` 是提問時給的編號。 */
const UnknownOutcomeParamsSchema = z.strictObject({
  namespace: listOf<string>((item) => typeof item === 'string', 0),
  interrupt_id: z.string(),
  response: z.strictObject({
    kind: z.literal(UNKNOWN_OUTCOME_KIND),
    question: z.string().regex(/^[0-9a-f]{32}$/u),
    answers: listOf<UnknownOutcomeAnswer>(
      (item) => UnknownOutcomeAnswerSchema.safeParse(item).success,
      1,
    ),
  }),
});

/** 回答「結果不明」的 `input.respond` 參數。 */
export type UnknownOutcomeParams = z.infer<typeof UnknownOutcomeParamsSchema>;
export type UnknownOutcomeResponse = UnknownOutcomeParams['response'];

/** `input.respond` 的參數是不是在回答「結果不明」，只看 `response.kind`，不管其餘的形狀對不對。 */
export function answersUnknownOutcome(params: unknown): boolean {
  const response = (params as { response?: unknown } | null | undefined)?.response;
  return (response as { kind?: unknown } | null | undefined)?.kind === UNKNOWN_OUTCOME_KIND;
}

/** 嚴格解析；形狀有一點不對就是 `undefined`，不補值、不剝欄位。 */
export function parseUnknownOutcomeParams(params: unknown): UnknownOutcomeParams | undefined {
  return UnknownOutcomeParamsSchema.safeParse(params).data;
}
