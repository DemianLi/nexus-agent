/**
 * 下行 `custom` channel 的名字→酬載表：**唯一的宣告**（[#4167](https://github.com/DemianLi/nexus-agent/issues/4167)）。
 *
 * `custom-frame.ts` 的 `CustomFramePayloads` 由這裡的 {@link CUSTOM_FRAME_PAYLOAD_SCHEMAS} 用 `z.infer` 導出；兩個產生者
 * （即時的 `ThreadPump`、歷史的 `conversation-history.ts`）只收導出的 `CustomFrameData`，讀方（`conversation.ts` 的 `reduceCustom`）
 * 對它的名字窮舉分派。**讀方在入口驗框**：`wire-parse.ts` 的 `readChannelFrame` 先用嚴格那份、不過再用寬鬆那份
 * （{@link LOOSE_CUSTOM_FRAME_PAYLOAD_SCHEMAS}，剝掉沒宣告的欄位），都不過就丟掉那一框；名字不在表上的跳過。測試拿嚴格那份對金樣向量
 * `custom-frame-vectors.json` 與兩個產生者在測試裡送出的每一顆框做解析。
 *
 * 各格酬載的 interface（`CompactionPayload`、`InboxPayload`……）與它們引用的實體（`WireGoal`、`WireQueuedInput`……）仍在各自的領域檔，
 * 跟這裡的 schema 逐欄相等，由 `custom-frame-schema.test.ts` 釘住。新增一種 `custom` frame：在領域檔宣告名字常數與酬載型別，
 * 在這裡的表上加一格，再到 `conversation.ts` 的 `CUSTOM_REDUCERS` 補那一格的分支（不補編不過）。
 *
 * @module
 */

import { z } from 'zod';

import { IMAGE_MEDIA_TYPES } from './attachments.js';
import { COMPACTION } from './compaction.js';
import { CONTEXT_MEASURE, MODEL_USAGE } from './context-pressure.js';
import { DELIVERABLES_PRESENTED } from './deliverables.js';
import { GOAL, GOAL_ACTIVATION, GOAL_PHASES } from './goal.js';
import { IMAGE_OFFLOAD } from './image-offload.js';
import { AGENT_MESSAGE, INBOX, SETTLE_NOTICE, SETTLE_REASONS } from './inbox.js';
import { LLM_RETRY, LLM_RETRY_STARTED } from './llm-retry.js';
import { MESSAGE_DISCARD } from './message-discard.js';
import { PLAN_MODE } from './plan-mode.js';
import { PROJECTION } from './projection.js';
import { SUBAGENT_CATALOG } from './subagent-catalog.js';
import { SUBAGENT_STATUS } from './subagent-status.js';
import { TITLE } from './title.js';
import { TODOS } from './todos.js';
import { WORKSPACE_CHANGES } from './workspace-changes.js';

/**
 * 宣告本身：物件工廠當參數，同一份宣告產出嚴格與寬鬆兩份。產生端與向量測試用嚴格的；web 的讀方用寬鬆的，見 `wire-parse.ts`。
 */
function declareCustomFrames(object: typeof z.strictObject) {
  /** 唯讀的物件：導出的型別每格 `readonly`，跟各領域檔的 interface 一致。嚴格與否看傳進來的工廠。 */
  function obj<S extends z.core.$ZodLooseShape>(shape: S) {
    return object(shape).readonly();
  }

  function list<T extends z.ZodType>(item: T) {
    return z.array(item).readonly();
  }

  const TurnStopCauseSchema = z.discriminatedUnion('kind', [
    obj({ kind: z.literal('user') }),
    obj({ kind: z.literal('parent') }),
    obj({ kind: z.literal('hook'), reason: z.string() }),
  ]);

  const settleReason = z.enum(SETTLE_REASONS);

  const WireAttachmentRefSchema = z.discriminatedUnion('type', [
    obj({
      type: z.literal('file'),
      attachmentId: z.string(),
      name: z.string(),
      bytes: z.number(),
    }),
    obj({
      type: z.literal('image'),
      attachmentId: z.string(),
      mediaType: z.enum(IMAGE_MEDIA_TYPES),
      bytes: z.number(),
      width: z.number(),
      height: z.number(),
      name: z.string().optional(),
    }),
  ]);

  const SubagentMentionSchema = obj({ kind: z.literal('subagent'), name: z.string() });

  const WireSessionReferenceSchema = obj({ sessionId: z.string(), label: z.string() });

  const settled = {
    kind: z.literal('subagent-settled'),
    reason: settleReason.optional(),
    cause: TurnStopCauseSchema.optional(),
  };

  const WireQueuedInputSourceSchema = z.discriminatedUnion('kind', [
    obj({ kind: z.literal('user') }),
    obj(settled),
    obj({ kind: z.literal('agent-message') }),
    obj({ kind: z.literal('goal') }),
    obj({ kind: z.literal('unrecognized'), original: z.string() }),
  ]);

  const WireClaimedSourceSchema = z.discriminatedUnion('kind', [
    obj(settled),
    obj({ kind: z.literal('agent-message'), senderSessionId: z.string(), runId: z.string() }),
    obj({ kind: z.literal('goal') }),
  ]);

  const WireQueuedInputSchema = obj({
    id: z.string(),
    text: z.string(),
    source: WireQueuedInputSourceSchema,
    attachments: list(WireAttachmentRefSchema).optional(),
    mention: SubagentMentionSchema.optional(),
  });

  const WireClaimedInputSchema = obj({
    id: z.string(),
    text: z.string(),
    references: list(WireSessionReferenceSchema).optional(),
    attachments: list(WireAttachmentRefSchema).optional(),
    mention: SubagentMentionSchema.optional(),
    source: WireClaimedSourceSchema.optional(),
  });

  const WireSummaryThresholdSchema = obj({
    type: z.enum(['messages', 'tokens']),
    value: z.number(),
  });

  const WireContextMessagePartsSchema = obj({
    summaryTokens: z.number(),
    injectedTokens: z.number(),
    toolResultTokens: z.number(),
    conversationTokens: z.number(),
    summaryIndexTokens: z.number().optional(),
  });

  const WireContextBreakdownSchema = obj({
    systemTokens: z.number(),
    toolsTokens: z.number(),
    messageTokens: z.number(),
    messageParts: WireContextMessagePartsSchema.optional(),
  });

  const WireContextMeasureSchema = obj({
    approxTokens: z.number(),
    messageCount: z.number(),
    thresholds: list(WireSummaryThresholdSchema),
    messagesCompactable: z.boolean().optional(),
    breakdown: WireContextBreakdownSchema.optional(),
  });

  const WirePresentedFileSchema = obj({ path: z.string(), description: z.string().optional() });

  const WireGoalSchema = obj({
    id: z.string(),
    revision: z.number(),
    objective: z.string(),
    phase: z.enum(GOAL_PHASES),
    blockedReason: obj({ code: z.string(), message: z.string() }).optional(),
    maxGoalRounds: z.number(),
    roundsStarted: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
  });

  const ImageOffloadItemSchema = obj({
    seq: z.number(),
    inboxId: z.string().optional(),
    positions: list(z.number()),
  });

  const WireTodoItemSchema = obj({
    content: z.string(),
    status: z.enum(['pending', 'in_progress', 'completed']),
  });

  /** 名字→酬載。鍵是各領域檔的名字常數。 */
  const payloads = {
    [COMPACTION]: obj({
      seq: z.number(),
      cutoff: z.number(),
      saved: z.boolean(),
      summary: z.string().optional(),
    }),
    [MODEL_USAGE]: obj({ inputTokens: z.number() }),
    [CONTEXT_MEASURE]: WireContextMeasureSchema,
    [DELIVERABLES_PRESENTED]: obj({
      callId: z.string(),
      seq: z.number(),
      files: list(WirePresentedFileSchema),
    }),
    [GOAL]: obj({ goal: WireGoalSchema.nullable() }),
    [GOAL_ACTIVATION]: obj({
      goal: obj({
        id: z.string(),
        revision: z.number(),
        activation: z.enum(['armed', 'disarmed']),
      }).optional(),
    }),
    [IMAGE_OFFLOAD]: obj({ items: list(ImageOffloadItemSchema) }),
    [INBOX]: obj({
      items: list(WireQueuedInputSchema),
      nextStep: list(WireQueuedInputSchema).optional(),
      claimed: WireClaimedInputSchema.optional(),
      claimedNextStep: list(WireClaimedInputSchema).optional(),
    }),
    [SETTLE_NOTICE]: obj({
      id: z.string(),
      reason: settleReason.optional(),
      cause: TurnStopCauseSchema.optional(),
    }),
    [AGENT_MESSAGE]: obj({
      id: z.string(),
      senderSessionId: z.string(),
      runId: z.string(),
      text: z.string(),
    }),
    [LLM_RETRY]: obj({
      retryId: z.string(),
      retry: z.number(),
      maxRetries: z.number(),
      delayMs: z.number(),
      code: z.string(),
    }),
    [LLM_RETRY_STARTED]: obj({ retryId: z.string(), retry: z.number() }),
    [MESSAGE_DISCARD]: obj({ messageId: z.string() }),
    [PLAN_MODE]: obj({ active: z.boolean() }),
    [PROJECTION]: obj({
      key: z.string(),
      version: z.number(),
      view: z.unknown(),
      failed: z.literal(true).optional(),
      session: z.string().optional(),
    }),
    [SUBAGENT_CATALOG]: obj({
      childId: z.string(),
      callId: z.string(),
      mode: z.enum(['one-shot', 'continuable']),
    }),
    [SUBAGENT_STATUS]: obj({
      items: list(obj({ runId: z.string(), status: z.enum(['running', 'idle']) })),
    }),
    [TITLE]: obj({ title: z.string() }),
    [TODOS]: obj({ todos: list(WireTodoItemSchema).nullable() }),
    [WORKSPACE_CHANGES]: obj({ seq: z.number() }),
  };

  return {
    payloads,
    entities: {
      TurnStopCauseSchema,
      WireAttachmentRefSchema,
      SubagentMentionSchema,
      WireSessionReferenceSchema,
      WireQueuedInputSourceSchema,
      WireClaimedSourceSchema,
      WireQueuedInputSchema,
      WireClaimedInputSchema,
      WireSummaryThresholdSchema,
      WireContextMessagePartsSchema,
      WireContextBreakdownSchema,
      WirePresentedFileSchema,
      WireGoalSchema,
      ImageOffloadItemSchema,
      WireTodoItemSchema,
    },
  };
}

const STRICT = declareCustomFrames(z.strictObject);

/** 嚴格的名字→酬載 schema：產生端與向量測試用。 */
export const CUSTOM_FRAME_PAYLOAD_SCHEMAS = STRICT.payloads;

/** 各格酬載引用的實體（嚴格），只給測試釘「跟領域檔的 interface 逐欄相等」。 */
export const CUSTOM_FRAME_ENTITY_SCHEMAS = STRICT.entities;

/**
 * 寬鬆的那一份：物件剝掉沒宣告的欄位，不拒收。只給讀方用（`wire-parse.ts`）。
 * `z.object` 與 `z.strictObject` 導出的型別相同，差在執行期收不收多的欄位，所以這裡當成同一個工廠傳進去（同 `channel-schema.ts`）。
 */
export const LOOSE_CUSTOM_FRAME_PAYLOAD_SCHEMAS = declareCustomFrames(
  z.object as unknown as typeof z.strictObject,
).payloads;

/** 表上的名字。 */
export type CustomFrameSchemaName = keyof typeof CUSTOM_FRAME_PAYLOAD_SCHEMAS;

/** 一顆 `custom` frame 的 `data`（`{ name, payload }`），嚴格：產生端的框檢查與向量測試用。 */
export const CustomFrameDataSchema = z.discriminatedUnion(
  'name',
  (Object.keys(CUSTOM_FRAME_PAYLOAD_SCHEMAS) as CustomFrameSchemaName[]).map((name) =>
    z.strictObject({ name: z.literal(name), payload: CUSTOM_FRAME_PAYLOAD_SCHEMAS[name] }),
  ) as unknown as [z.ZodObject, ...z.ZodObject[]],
);

/** 一顆 `custom` 框的信封，嚴格。信封的欄位同 `channel-schema.ts` 的 `ChannelEventSchema`。 */
export const CustomEventSchema = z.strictObject({
  type: z.literal('event'),
  method: z.literal('custom'),
  params: z.strictObject({
    namespace: z.array(z.string()).readonly(),
    timestamp: z.number(),
    node: z.string().optional(),
    data: CustomFrameDataSchema,
  }),
  seq: z.number().optional(),
  event_id: z.string().optional(),
});
