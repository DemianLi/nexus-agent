/**
 * 上行 28 支命令成功回應的 `result`：**唯一的宣告**，一支方法一個 zod schema（{@link UPLINK_RESULT_SCHEMAS}）。
 *
 * `uplink-results.ts` 的 `UplinkResults` 由這裡用 `z.infer` 導出；handler 的 `successResponse` 與 client 的回傳型別都對它編譯。
 * **client 在執行期拿它驗回應**（#3324）：`wire-parse.ts` 先用嚴格那份、不過再用寬鬆那份（{@link LOOSE_UPLINK_RESULT_SCHEMAS}），
 * 都不過是 `invalid_response`。測試拿嚴格那份對金樣向量 `uplink-result-vectors.json` 做解析。
 *
 * 28 支的結果都是同一種外殼：`{ ok: true, value }` 或 `{ ok: false, error: { code, … } }`（#3324），錯誤碼一律底線。
 * `value` 裡的實體（`SkillEntry`、`ModelCatalog`、`WireFeedbackItem`……）仍是各自模組的 interface，這裡的 schema 跟它們逐欄相等，
 * 由 `uplink-result-schema.test.ts` 釘住。物件在嚴格那份不收沒宣告的欄位，寬鬆那份剝掉。
 *
 * @module
 */

import { z } from 'zod';

import { GOAL_PHASES } from './goal.js';
import type { RpcMethod } from './protocol.js';
import { THREAD_ACTIVITY_KINDS } from './thread-management.js';

/**
 * 宣告本身：物件工廠當參數，同一份宣告產出嚴格與寬鬆兩份（#3324）。handler 與向量測試用嚴格的；web 的讀方用寬鬆的，見 `wire-parse.ts`。
 */
function declareResults(object: typeof z.strictObject) {
  /** 唯讀的物件：導出的型別每格 `readonly`，跟各模組的 interface 一致。嚴格與否看傳進來的工廠。 */
  function obj<S extends z.core.$ZodLooseShape>(shape: S) {
    return object(shape).readonly();
  }

  function list<T extends z.ZodType>(item: T) {
    return z.array(item).readonly();
  }

  function ok<V extends z.ZodType>(value: V) {
    return obj({ ok: z.literal(true), value });
  }

  function failed<E extends z.ZodType>(error: E) {
    return obj({ ok: z.literal(false), error });
  }

  function code<C extends string>(name: C) {
    return obj({ code: z.literal(name) });
  }

  const accepted = ok(obj({ accepted: z.literal(true) }));

  const threadNotFound = code('thread_not_found');

  const SlashDescriptorSchema = obj({
    name: z.string(),
    description: z.string(),
    input: obj({ hint: z.string(), attachments: z.boolean().optional() }).optional(),
    runWhileBusy: list(z.string()).optional(),
  });

  const SkillEntrySchema = obj({
    name: z.string(),
    description: z.string(),
    whenToUse: z.string().optional(),
    path: z.string().optional(),
    modelInvocable: z.boolean(),
  });

  const SubagentKindSchema = obj({ name: z.string(), description: z.string() });

  /** core 的 `FEEDBACK_CATEGORIES`；兩邊相等由測試釘住。 */
  const feedbackCategory = z.enum([
    'task-result',
    'instruction-following',
    'product-interaction',
    'service-stability',
    'resource-cost',
    'security-privacy-permission',
    'other',
  ]);

  const WireFeedbackItemSchema = obj({
    messageId: z.string(),
    rating: z.enum(['positive', 'negative']),
    note: z.string().optional(),
    category: feedbackCategory.optional(),
    version: z.string(),
    createdAt: z.number(),
    updatedAt: z.number(),
  });

  /** 評的那則回覆找不到，或這條 thread 在這台 serve 上沒開過（沒有日誌可評）。 */
  const feedbackTargetNotFound = obj({
    code: z.literal('target_not_found'),
    messageId: z.string(),
  });
  /** `feedback.list`、`feedback.record` 沒有對象的 id：只有這條 thread 沒開過這一種。 */
  const threadNotOpened = code('target_not_found');
  const feedbackVersionConflict = obj({
    code: z.literal('version_conflict'),
    current: WireFeedbackItemSchema.nullable(),
  });

  const GoalPauseStateSchema = obj({
    id: z.string(),
    revision: z.number(),
    phase: z.enum(GOAL_PHASES),
  });

  const fileStat = { path: z.string(), version: z.string(), bytes: z.number() };

  const DeliverableFileStatSchema = obj(fileStat);

  const DeliverableFilePageSchema = obj({
    ...fileStat,
    offset: z.number(),
    text: z.string(),
    lines: z.number(),
    eof: z.boolean(),
  });

  /** `deliverable.readBytes` 成功時 JSON 那一段的 `value`：位元組不在這裡，在表單的另一段（見 `deliverables.ts` 的 `encodeBinaryResult`）。 */
  const DeliverableBytesMetadataSchema = obj({
    ...fileStat,
    offset: z.number(),
    eof: z.boolean(),
  });

  const deliverableReadError = z.discriminatedUnion('code', [
    obj({
      code: z.enum([
        'deliverable_no_anchor',
        'deliverable_not_found',
        'deliverable_not_regular_file',
        'deliverable_not_text',
      ]),
      message: z.string(),
    }),
    obj({
      code: z.literal('deliverable_too_large'),
      message: z.string(),
      /** 被超過的那個上限（位元組）：頁的上限，或整檔的上限。產生處漏帶上限時是 `null`（handler 不編一個數字）。 */
      maxBytes: z.number().nullable(),
    }),
  ]);

  const ModelSelectionSchema = obj({
    modelId: z.string(),
    reasoningEffort: z.string().optional(),
  });

  const ModelCatalogSchema = obj({
    default: ModelSelectionSchema,
    models: list(
      obj({
        id: z.string(),
        name: z.string(),
        description: z.string().optional(),
        reasoning: obj({
          efforts: list(
            obj({
              id: z.string(),
              name: z.string(),
              description: z.string().optional(),
            }),
          ),
          defaultEffort: z.string().optional(),
        }).optional(),
      }),
    ),
  });

  const ModelSelectionStateSchema = obj({
    lastUsed: ModelSelectionSchema.nullable(),
    next: ModelSelectionSchema.nullable(),
  });

  const presetOption = obj({
    value: z.string(),
    name: z.string(),
    description: z.string().optional(),
  });

  const PermissionCatalogSchema = obj({
    options: list(presetOption),
    defaultOptions: list(presetOption),
    defaultPreset: z.string(),
  });

  const pinnedSet = obj({ pinnedThreadIds: list(z.string()) });
  const archivedSet = obj({ archivedThreadIds: list(z.string()) });

  /** 「方法 → 成功回應的 `result`」。少一支、多一支方法都編不過。 */
  const UPLINK_RESULT_SCHEMAS = {
    'run.start': ok(obj({ run_id: z.string() })),
    'input.respond': accepted,
    'slash.list': ok(obj({ commands: list(SlashDescriptorSchema) })),
    'slash.run': ok(
      z.discriminatedUnion('kind', [
        obj({ kind: z.literal('unknown') }),
        obj({
          kind: z.literal('success'),
          command_id: z.string(),
          text: z.string().optional(),
        }),
        obj({
          kind: z.literal('error'),
          command_id: z.string().optional(),
          text: z.string(),
        }),
      ]),
    ),
    'skill.list': ok(obj({ skills: list(SkillEntrySchema) })),
    'run.cancel': accepted,
    'queue.update': accepted,
    'subagent.send': accepted,
    'subagent.interrupt': accepted,
    'subagent.list': ok(obj({ subagents: list(SubagentKindSchema) })),
    'feedback.put': z.discriminatedUnion('ok', [
      ok(WireFeedbackItemSchema),
      failed(
        z.discriminatedUnion('code', [
          feedbackTargetNotFound,
          feedbackVersionConflict,
          code('note_blank'),
          obj({
            code: z.literal('note_too_large'),
            maxBytes: z.number(),
            actualBytes: z.number(),
          }),
        ]),
      ),
    ]),
    'feedback.delete': z.discriminatedUnion('ok', [
      ok(obj({ absent: z.literal(true) })),
      failed(z.discriminatedUnion('code', [feedbackTargetNotFound, feedbackVersionConflict])),
    ]),
    'feedback.list': z.discriminatedUnion('ok', [
      ok(obj({ items: list(WireFeedbackItemSchema) })),
      failed(threadNotOpened),
    ]),
    'feedback.record': z.discriminatedUnion('ok', [
      ok(obj({ recorded: z.literal(true) })),
      failed(threadNotOpened),
    ]),
    'goal.pause': z.discriminatedUnion('ok', [
      ok(obj({ goal: GoalPauseStateSchema })),
      failed(
        z.discriminatedUnion('code', [
          /** 這條 thread 沒有目前的目標（沒建過或清掉了）。 */
          code('goal_not_found'),
          /** 帶來的 ref 過期（身分不同或修訂變了）；`current` 是現在的樣子，讓呼叫端不必再讀一次。 */
          obj({ code: z.literal('goal_stale'), current: GoalPauseStateSchema }),
          /** 目標不是 active（已經暫停、被擋住或完成了），沒有東西可暫停。 */
          obj({ code: z.literal('goal_not_active'), phase: z.enum(GOAL_PHASES) }),
        ]),
      ),
    ]),
    'deliverable.read': z.discriminatedUnion('ok', [
      ok(DeliverableFilePageSchema),
      failed(deliverableReadError),
    ]),
    'deliverable.readBytes': z.discriminatedUnion('ok', [
      ok(DeliverableBytesMetadataSchema),
      failed(deliverableReadError),
    ]),
    'model.catalog': ok(obj({ catalog: ModelCatalogSchema, selection: ModelSelectionStateSchema })),
    'model.select': z.discriminatedUnion('ok', [
      ok(obj({ selected: ModelSelectionSchema })),
      failed(obj({ code: z.literal('model_unavailable'), modelId: z.string() })),
    ]),
    'permission.catalog': ok(obj({ catalog: PermissionCatalogSchema })),
    'thread.pin': z.discriminatedUnion('ok', [
      ok(pinnedSet),
      failed(z.discriminatedUnion('code', [threadNotFound, code('thread_archived')])),
    ]),
    'thread.unpin': ok(pinnedSet),
    'thread.archive': z.discriminatedUnion('ok', [
      ok(archivedSet),
      failed(
        z.discriminatedUnion('code', [
          threadNotFound,
          obj({
            code: z.literal('thread_active'),
            activity: list(z.enum(THREAD_ACTIVITY_KINDS)).optional(),
          }),
        ]),
      ),
    ]),
    'thread.unarchive': ok(archivedSet),
    'thread.rename': z.discriminatedUnion('ok', [
      ok(obj({ title: z.string(), seq: z.number() })),
      failed(
        z.discriminatedUnion('code', [
          threadNotFound,
          obj({ code: z.literal('title_invalid'), message: z.string().optional() }),
        ]),
      ),
    ]),
    'thread.fork': z.discriminatedUnion('ok', [
      ok(obj({ threadId: z.string() })),
      failed(z.discriminatedUnion('code', [threadNotFound, code('fork_unavailable')])),
    ]),
    'thread.delete': z.discriminatedUnion('ok', [
      ok(obj({ threadId: z.string(), deletedAt: z.number(), expiresAt: z.number() })),
      failed(
        z.discriminatedUnion('code', [threadNotFound, code('thread_busy'), code('thread_deleted')]),
      ),
    ]),
    'thread.restore': z.discriminatedUnion('ok', [
      ok(obj({ threadId: z.string() })),
      failed(
        z.discriminatedUnion('code', [
          code('thread_not_deleted'),
          code('thread_busy'),
          code('restore_expired'),
          code('restore_conflict'),
        ]),
      ),
    ]),
  } as const satisfies { readonly [M in RpcMethod]: z.ZodType };

  return {
    SlashDescriptorSchema,
    SkillEntrySchema,
    SubagentKindSchema,
    WireFeedbackItemSchema,
    GoalPauseStateSchema,
    DeliverableFileStatSchema,
    DeliverableFilePageSchema,
    DeliverableBytesMetadataSchema,
    ModelSelectionSchema,
    ModelCatalogSchema,
    ModelSelectionStateSchema,
    PermissionCatalogSchema,
    UPLINK_RESULT_SCHEMAS,
  };
}

export const {
  SlashDescriptorSchema,
  SkillEntrySchema,
  SubagentKindSchema,
  WireFeedbackItemSchema,
  GoalPauseStateSchema,
  DeliverableFileStatSchema,
  DeliverableFilePageSchema,
  DeliverableBytesMetadataSchema,
  ModelSelectionSchema,
  ModelCatalogSchema,
  ModelSelectionStateSchema,
  PermissionCatalogSchema,
  UPLINK_RESULT_SCHEMAS,
} = declareResults(z.strictObject);

/** 寬鬆的那一份：物件剝掉沒宣告的欄位。只給讀方用（`wire-parse.ts`）；型別同嚴格的，理由見 `channel-schema.ts` 的 `LOOSE_CHANNELS`。 */
export const LOOSE_UPLINK_RESULT_SCHEMAS = declareResults(
  z.object as unknown as typeof z.strictObject,
).UPLINK_RESULT_SCHEMAS;

/** 一支方法的 `result` 照宣告導出的型別。`deliverable.readBytes` 是 JSON 那一段的形狀（沒有 `data`）。 */
export type UplinkResultOf<M extends RpcMethod> = z.infer<(typeof UPLINK_RESULT_SCHEMAS)[M]>;

/** 一支方法成功時 `value` 的型別（每支的結果都是 `{ ok: true, value }｜{ ok: false, error }`）。 */
export type UplinkValueOf<M extends RpcMethod> = Extract<
  UplinkResultOf<M>,
  { readonly ok: true }
>['value'];
