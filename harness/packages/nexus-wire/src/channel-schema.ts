/**
 * 下行四個核心 channel（`messages`、`tools`、`lifecycle`、`input`）的 `data` 與信封：**唯一的宣告**
 * （[#3336](https://github.com/DemianLi/nexus-agent/issues/3336)）。
 *
 * 型別由 schema 用 `z.infer` 導出；兩個產生者（即時的 `ThreadPump`、歷史的 `conversation-history.ts`）與讀方
 * （`conversation.ts` 的折疊器）都對導出的型別編譯。**執行期不拿它驗框**（[#3324](https://github.com/DemianLi/nexus-agent/issues/3324)）：
 * 用到 schema 值的只有測試，它對金樣向量 `channel-frame-vectors.json` 與兩個產生者在測試裡送出的每一顆框做嚴格解析。
 *
 * **這個檔只能以 `import type` 進瀏覽器**：web 的 eslint 擋以值的方式 import 它與 `zod`，主入口 `index.ts` 只 `export type`，
 * zod 因此不進 web 的 bundle。
 *
 * 契約是讀方今天實際讀的欄位：兩個產生者都送、讀方不讀的欄位不在這裡；只有一方送的寫成那種事件專有（例如只有歷史送的人話）。
 * 物件一律嚴格，不收沒宣告的欄位。`custom` channel 的名字→酬載表另在 `custom-frame.ts`。
 *
 * @module
 */

import { z } from 'zod';

import { IMAGE_MEDIA_TYPES } from './attachments.js';
import type { TurnStopCause } from './conversation.js';

/** 線上的 JSON 值。陣列與物件唯讀：產生者手上的多半是唯讀的。 */
export type WireJson =
  null | boolean | number | string | readonly WireJson[] | { readonly [key: string]: WireJson };

const json: z.ZodType<WireJson> = z.json();

function list<T extends z.ZodType>(item: T) {
  return z.array(item).readonly();
}

const textDelta = z.strictObject({ type: z.literal('text-delta'), text: z.string() });
const reasoningDelta = z.strictObject({
  type: z.literal('reasoning-delta'),
  reasoning: z.string(),
});

const sessionReference = z.strictObject({ sessionId: z.string(), label: z.string() });

const attachmentRef = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('file'),
    attachmentId: z.string(),
    name: z.string(),
    bytes: z.number(),
  }),
  z.strictObject({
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
export const MessagesDataSchema = z.union([
  z.strictObject({
    event: z.literal('message-start'),
    role: z.literal('ai'),
    run_id: z.string(),
    id: z.string().optional(),
  }),
  z.strictObject({
    event: z.literal('message-start'),
    role: z.literal('human'),
    id: z.string(),
    references: list(sessionReference).optional(),
    attachments: list(attachmentRef).optional(),
    omittedAttachments: list(z.number()).optional(),
    mention: z.strictObject({ kind: z.literal('subagent'), name: z.string() }).optional(),
  }),
  z.strictObject({
    event: z.literal('content-block-delta'),
    run_id: z.string(),
    delta: z.discriminatedUnion('type', [textDelta, reasoningDelta]),
  }),
  z.strictObject({ event: z.literal('content-block-delta'), id: z.string(), delta: textDelta }),
  z.strictObject({
    event: z.literal('message-finish'),
    run_id: z.string(),
    digest: z.strictObject({ text: z.string(), reasoning: z.string() }).optional(),
  }),
  z.strictObject({ event: z.literal('message-finish'), id: z.string() }),
  z.strictObject({ event: z.literal('error'), run_id: z.string(), message: z.string() }),
]);

const toolFigure = z.union([
  z.strictObject({ type: z.string(), title: z.string(), svg: z.string() }),
  z.strictObject({ type: z.string(), title: z.string(), withheld: z.string() }),
]);

/**
 * `tools` 的 `data`。`tool-finished` 成功與失敗共用一種：失敗的帶 `failed: true` 與錯誤碼，成功的帶給專屬卡的 `meta`（純 JSON）與畫圖工具的圖。
 */
export const ToolsDataSchema = z.discriminatedUnion('event', [
  z.strictObject({
    event: z.literal('tool-started'),
    tool_call_id: z.string(),
    tool_name: z.string(),
    input: z.string(),
  }),
  z.strictObject({ event: z.literal('tool-suspended'), tool_call_id: z.string() }),
  z.strictObject({
    event: z.literal('tool-finished'),
    tool_call_id: z.string(),
    failed: z.boolean().optional(),
    message: z.string().optional(),
    meta: json.optional(),
    figure: toolFigure.optional(),
    code: z.string().optional(),
  }),
  z.strictObject({
    event: z.literal('tool-error'),
    tool_call_id: z.string(),
    message: z.string(),
    code: z.string().optional(),
  }),
]);

const turnStopCause: z.ZodType<TurnStopCause> = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({ kind: z.literal('parent') }),
  z.strictObject({ kind: z.literal('hook'), reason: z.string() }),
]);

/**
 * `lifecycle` 的 `data`。讀方只看 root（`graph_name: 'root'`、namespace 是 `[]`）那幾顆；子層的起訖照樣送。
 *
 * 被中止的那一顆另成一種：`aborted: true` 帶在 root 的收尾（`completed` 或 `failed`）上，跟原因一起，不帶錯誤字串
 * （`AgentStatus` 沒有「被中止」）。撞到輸出上限的 `maxTokens`、被準入閘門擋下的 `blocked` 帶在 `completed` 上。
 */
export const LifecycleDataSchema = z.union([
  z.strictObject({ event: z.literal('started'), graph_name: z.string() }),
  z.strictObject({ event: z.literal('running'), graph_name: z.string() }),
  z.strictObject({
    event: z.literal('completed'),
    graph_name: z.string(),
    maxTokens: z.literal(true).optional(),
    blocked: z.literal(true).optional(),
  }),
  z.strictObject({
    event: z.literal('failed'),
    graph_name: z.string(),
    error: z.string().optional(),
    code: z.string().optional(),
  }),
  z.strictObject({
    event: z.enum(['completed', 'failed']),
    graph_name: z.literal('root'),
    aborted: z.literal(true),
    cause: turnStopCause.optional(),
  }),
]);

const questionItem = z.strictObject({
  id: z.string(),
  question: z.string(),
  header: z.string().optional(),
  detail: z.string().optional(),
  options: list(
    z.strictObject({ label: z.string(), description: z.string().optional() }),
  ).optional(),
  multiSelect: z.boolean().optional(),
  intent: z
    .strictObject({
      kind: z.literal('plan-review'),
      approve: z.string(),
      callId: z.string().optional(),
    })
    .optional(),
});

const actionRequest = z.strictObject({
  name: z.string(),
  args: json.optional(),
  description: z.string().optional(),
});
const reviewConfig = z.strictObject({
  actionName: z.string(),
  allowedDecisions: list(z.string()),
});

/** 認得的中斷種類：帶這幾個 `kind` 的酬載一定要有那一種的欄位，不落到「認不得」那一支。 */
const KNOWN_INTERRUPT_KINDS: ReadonlySet<string> = new Set(['approval', 'question', 'host_tool']);

/**
 * `input.requested` 的 `payload`，以 `kind` 判別：核准、問答、宿主頁工具。
 *
 * - 沒有 `kind`、帶 `actionRequests` 的是基座 `interruptOn` 的形狀：讀方當核准（向後相容，產品路徑上已沒有生產者）。
 * - 認不得的中斷只留 `kind`（沒有就整個空著）：讀方對它明著壞掉，讀的只有這一格。
 */
export const InterruptPayloadSchema = z.union([
  z.strictObject({
    kind: z.literal('approval'),
    actionRequests: list(actionRequest),
    reviewConfigs: list(reviewConfig),
  }),
  z.strictObject({
    actionRequests: list(actionRequest),
    reviewConfigs: list(reviewConfig).optional(),
  }),
  z.strictObject({
    kind: z.literal('question'),
    questions: list(questionItem),
    origin: z
      .strictObject({
        kind: z.literal('mcp-elicitation'),
        server: z.string(),
        tool: z.string(),
        arguments: json,
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('host_tool'),
    name: z.string(),
    args: z.record(z.string(), json),
  }),
  z.strictObject({
    kind: z
      .string()
      .refine((kind) => !KNOWN_INTERRUPT_KINDS.has(kind))
      .optional(),
  }),
]);

/** `input` 的 `data`：協定的 `input.requested` 只有這一種，沒有 `event`。 */
export const InputRequestedDataSchema = z.strictObject({
  interrupt_id: z.string(),
  payload: InterruptPayloadSchema,
});

function envelope<M extends string, D extends z.ZodType>(method: M, data: D) {
  return z.strictObject({
    type: z.literal('event'),
    method: z.literal(method),
    params: z.strictObject({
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
export const ChannelEventSchema = z.discriminatedUnion('method', [
  envelope('messages', MessagesDataSchema),
  envelope('tools', ToolsDataSchema),
  envelope('lifecycle', LifecycleDataSchema),
  envelope('input.requested', InputRequestedDataSchema),
]);

export type ToolFigureData = NonNullable<Extract<ToolsData, { event: 'tool-finished' }>['figure']>;
export type MessagesData = z.infer<typeof MessagesDataSchema>;
export type ToolsData = z.infer<typeof ToolsDataSchema>;
export type LifecycleData = z.infer<typeof LifecycleDataSchema>;
export type InterruptPayload = z.infer<typeof InterruptPayloadSchema>;
export type InputRequestedData = z.infer<typeof InputRequestedDataSchema>;
export type ChannelEvent = z.infer<typeof ChannelEventSchema>;
