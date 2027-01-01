/**
 * 下行四個核心 channel（`messages`、`tools`、`lifecycle`、`input`）的 `data` 與信封：**唯一的宣告**
 * （[#3336](https://github.com/DemianLi/nexus-agent/issues/3336)）。
 *
 * 型別由 schema 用 `z.infer` 導出；兩個產生者（即時的 `ThreadPump`、歷史的 `conversation-history.ts`）與讀方
 * （`conversation.ts` 的折疊器）都對導出的型別編譯。**讀方在入口驗框**：
 * `wire-parse.ts` 拿這裡的寬鬆那份驗即時框、歷史頁與全域下行的 `data`，形狀不對的那一顆丟掉。測試拿嚴格那份對金樣向量
 * `channel-frame-vectors.json` 與兩個產生者在測試裡送出的每一顆框做解析。zod 因此進 web 的包。
 *
 * 契約是讀方今天實際讀的欄位：兩個產生者都送、讀方不讀的欄位不在這裡；只有一方送的寫成那種事件專有（例如只有歷史送的人話）。
 * 物件在嚴格那份不收沒宣告的欄位，寬鬆那份剝掉。
 *
 * @module
 */

import { z } from 'zod';

import { IMAGE_MEDIA_TYPES } from './attachments.js';
import type { TurnStopCause } from './conversation.js';
import { unknownOutcomePayloadSchema } from './unknown-outcome-question.js';

/** 線上的 JSON 值。陣列與物件唯讀：產生者手上的多半是唯讀的。 */
export type WireJson =
  null | boolean | number | string | readonly WireJson[] | { readonly [key: string]: WireJson };

const json: z.ZodType<WireJson> = z.json();

function list<T extends z.ZodType>(item: T) {
  return z.array(item).readonly();
}

/** 認得的中斷種類：帶這幾個 `kind` 的酬載一定要有那一種的欄位，不落到「認不得」那一支。 */
const KNOWN_INTERRUPT_KINDS: ReadonlySet<string> = new Set([
  'approval',
  'question',
  'host_tool',
  'unknown_outcome',
]);

/**
 * 宣告本身：物件工廠當參數，同一份宣告產出嚴格與寬鬆兩份。產生端與向量測試用嚴格的；web 的讀方用寬鬆的，見 `wire-parse.ts`。
 * 寬鬆的 union 照順序取第一支過得了的，所以靠嚴格模式才分得開的兩支（`lifecycle` 被中止的收尾與一般的收尾），較特定的那支排前面。
 */
function declareChannels(object: typeof z.strictObject) {
  const textDelta = object({ type: z.literal('text-delta'), text: z.string() });
  const reasoningDelta = object({
    type: z.literal('reasoning-delta'),
    reasoning: z.string(),
  });

  const sessionReference = object({ sessionId: z.string(), label: z.string() });

  const attachmentRef = z.discriminatedUnion('type', [
    object({
      type: z.literal('file'),
      attachmentId: z.string(),
      name: z.string(),
      bytes: z.number(),
    }),
    object({
      type: z.literal('image'),
      attachmentId: z.string(),
      mediaType: z.enum(IMAGE_MEDIA_TYPES),
      bytes: z.number(),
      width: z.number(),
      height: z.number(),
      name: z.string().optional(),
    }),
  ]);

  /**
   * `messages` 的 `data`。一則訊息的 key：回覆是 `run_id`，歷史重播的人話是 `id`（讀方取 `run_id ?? id`）。
   *
   * - `message-start`：回覆帶 `role: 'ai'`，`id` 是日誌記的訊息 id（評分用，歷史沒記到就不帶）；人話只有歷史送（即時的人話走 `inbox`），
   *   帶它自己的引用、附件、被省略的附件位置與點名。
   * - `content-block-delta`：回覆是正文或推理，人話只有正文。
   * - `message-finish`：root 回覆的即時那則帶 `digest`。
   * - `error`：串流中斷的那則。
   */
  const MessagesDataSchema = z.union([
    object({
      event: z.literal('message-start'),
      role: z.literal('ai'),
      run_id: z.string(),
      id: z.string().optional(),
    }),
    object({
      event: z.literal('message-start'),
      role: z.literal('human'),
      id: z.string(),
      references: list(sessionReference).optional(),
      attachments: list(attachmentRef).optional(),
      omittedAttachments: list(z.number()).optional(),
      mention: object({ kind: z.literal('subagent'), name: z.string() }).optional(),
    }),
    object({
      event: z.literal('content-block-delta'),
      run_id: z.string(),
      delta: z.discriminatedUnion('type', [textDelta, reasoningDelta]),
    }),
    object({ event: z.literal('content-block-delta'), id: z.string(), delta: textDelta }),
    object({
      event: z.literal('message-finish'),
      run_id: z.string(),
      digest: object({ text: z.string(), reasoning: z.string() }).optional(),
    }),
    object({ event: z.literal('message-finish'), id: z.string() }),
    object({ event: z.literal('error'), run_id: z.string(), message: z.string() }),
  ]);

  const toolFigure = z.union([
    object({ type: z.string(), title: z.string(), svg: z.string() }),
    object({ type: z.string(), title: z.string(), withheld: z.string() }),
  ]);

  /**
   * `tools` 的 `data`。`tool-finished` 成功與失敗共用一種：失敗的帶 `failed: true` 與錯誤碼，成功的帶給專屬卡的 `meta`（純 JSON）與畫圖工具的圖。
   */
  const ToolsDataSchema = z.discriminatedUnion('event', [
    object({
      event: z.literal('tool-started'),
      tool_call_id: z.string(),
      tool_name: z.string(),
      input: z.string(),
    }),
    object({ event: z.literal('tool-suspended'), tool_call_id: z.string() }),
    /**
     * 停在核准點的這一顆被人核准了。時刻是 frame 的 `timestamp`，取自日誌那一顆 `approval/decided`（`allowed-once`）的時刻，
     * 即時與歷史同一個值。只由 harness 發，基座不發。
     */
    object({ event: z.literal('tool-approved'), tool_call_id: z.string() }),
    object({
      event: z.literal('tool-finished'),
      tool_call_id: z.string(),
      failed: z.boolean().optional(),
      message: z.string().optional(),
      meta: json.optional(),
      figure: toolFigure.optional(),
      code: z.string().optional(),
    }),
    object({
      event: z.literal('tool-error'),
      tool_call_id: z.string(),
      message: z.string(),
      code: z.string().optional(),
    }),
  ]);

  const turnStopCause: z.ZodType<TurnStopCause> = z.discriminatedUnion('kind', [
    object({ kind: z.literal('user') }),
    object({ kind: z.literal('parent') }),
    object({ kind: z.literal('hook'), reason: z.string() }),
  ]);

  /**
   * `lifecycle` 的 `data`。讀方只看 root（`graph_name: 'root'`、namespace 是 `[]`）那幾顆；子層的起訖照樣送。
   *
   * 被中止的那一顆另成一種：`aborted: true` 帶在 root 的收尾（`completed` 或 `failed`）上，跟原因一起，不帶錯誤字串
   * （`AgentStatus` 沒有「被中止」）。撞到輸出上限的 `maxTokens`、被準入閘門擋下的 `blocked` 帶在 `completed` 上。
   */
  const LifecycleDataSchema = z.union([
    object({
      event: z.enum(['completed', 'failed']),
      graph_name: z.literal('root'),
      aborted: z.literal(true),
      cause: turnStopCause.optional(),
    }),
    object({ event: z.literal('started'), graph_name: z.string() }),
    object({ event: z.literal('running'), graph_name: z.string() }),
    object({
      event: z.literal('completed'),
      graph_name: z.string(),
      maxTokens: z.literal(true).optional(),
      blocked: z.literal(true).optional(),
    }),
    object({
      event: z.literal('failed'),
      graph_name: z.string(),
      error: z.string().optional(),
      code: z.string().optional(),
    }),
  ]);

  const questionItem = object({
    id: z.string(),
    question: z.string(),
    header: z.string().optional(),
    detail: z.string().optional(),
    options: list(object({ label: z.string(), description: z.string().optional() })).optional(),
    multiSelect: z.boolean().optional(),
    intent: object({
      kind: z.literal('plan-review'),
      approve: z.string(),
      callId: z.string().optional(),
    }).optional(),
  });

  const actionRequest = object({
    name: z.string(),
    args: json.optional(),
    description: z.string().optional(),
  });
  const reviewConfig = object({
    actionName: z.string(),
    allowedDecisions: list(z.string()),
  });

  /**
   * `input.requested` 的 `payload`，以 `kind` 判別：核准、問答、宿主頁工具、上一次的結果不明。
   *
   * - 沒有 `kind`、帶 `actionRequests` 的是基座 `interruptOn` 的形狀：讀方當核准（向後相容，產品路徑上已沒有生產者）。
   * - 認不得的中斷只留 `kind`（沒有就整個空著）：讀方對它明著壞掉，讀的只有這一格。
   */
  const InterruptPayloadSchema = z.union([
    object({
      kind: z.literal('approval'),
      actionRequests: list(actionRequest),
      reviewConfigs: list(reviewConfig),
    }),
    object({
      // 寬鬆模式會剝掉沒宣告的鍵：不明擋 `kind`，壞掉的 `approval` 剝掉 `kind` 就落到這一支，被改判成核准。
      kind: z.never().optional(),
      actionRequests: list(actionRequest),
      reviewConfigs: list(reviewConfig).optional(),
    }),
    object({
      kind: z.literal('question'),
      questions: list(questionItem),
      origin: object({
        kind: z.literal('mcp-elicitation'),
        server: z.string(),
        tool: z.string(),
        arguments: json,
      }).optional(),
    }),
    object({
      kind: z.literal('host_tool'),
      name: z.string(),
      args: z.record(z.string(), json),
    }),
    unknownOutcomePayloadSchema(object),
    object({
      kind: z
        .string()
        .refine((kind) => !KNOWN_INTERRUPT_KINDS.has(kind))
        .optional(),
    }),
  ]);

  /** `input` 的 `data`：協定的 `input.requested` 只有這一種，沒有 `event`。 */
  const InputRequestedDataSchema = object({
    interrupt_id: z.string(),
    payload: InterruptPayloadSchema,
  });

  function envelope<M extends string, D extends z.ZodType>(method: M, data: D) {
    return object({
      type: z.literal('event'),
      method: z.literal(method),
      params: object({
        namespace: list(z.string()),
        timestamp: z.number(),
        node: z.string().optional(),
        data,
      }),
      seq: z.number().optional(),
      event_id: z.string().optional(),
    });
  }

  /**
   * 四個核心 channel 的一顆下行框。`seq` 與 `event_id` 只有即時的帶（歷史的一律不帶，見 `protocol.ts` 的 `historyPath`）；
   * `node` 是基座給的節點名，即時的 `messages`、`tools`、`lifecycle` 有給就帶。
   */
  const ChannelEventSchema = z.discriminatedUnion('method', [
    envelope('messages', MessagesDataSchema),
    envelope('tools', ToolsDataSchema),
    envelope('lifecycle', LifecycleDataSchema),
    envelope('input.requested', InputRequestedDataSchema),
  ]);

  return {
    MessagesDataSchema,
    ToolsDataSchema,
    LifecycleDataSchema,
    InterruptPayloadSchema,
    InputRequestedDataSchema,
    ChannelEventSchema,
  };
}

export const {
  MessagesDataSchema,
  ToolsDataSchema,
  LifecycleDataSchema,
  InterruptPayloadSchema,
  InputRequestedDataSchema,
  ChannelEventSchema,
} = declareChannels(z.strictObject);

/**
 * 寬鬆的那一份：物件剝掉沒宣告的欄位，不拒收。只給讀方用（`wire-parse.ts`）。
 * `z.object` 與 `z.strictObject` 導出的型別相同，差在執行期收不收多的欄位，所以這裡當成同一個工廠傳進去。
 */
export const LOOSE_CHANNELS = declareChannels(z.object as unknown as typeof z.strictObject);

export type ToolFigureData = NonNullable<Extract<ToolsData, { event: 'tool-finished' }>['figure']>;
export type MessagesData = z.infer<typeof MessagesDataSchema>;
export type ToolsData = z.infer<typeof ToolsDataSchema>;
export type LifecycleData = z.infer<typeof LifecycleDataSchema>;
export type InterruptPayload = z.infer<typeof InterruptPayloadSchema>;
export type InputRequestedData = z.infer<typeof InputRequestedDataSchema>;
export type ChannelEvent = z.infer<typeof ChannelEventSchema>;
