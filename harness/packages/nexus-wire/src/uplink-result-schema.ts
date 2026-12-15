/**
 * 上行 28 支命令成功回應的 `result`：**唯一的宣告**，一支方法一個 zod schema（{@link UPLINK_RESULT_SCHEMAS}）。
 *
 * `uplink-results.ts` 的 `UplinkResults` 由這裡用 `z.infer` 導出；handler 的 `successResponse` 與 client 的回傳型別都對它編譯。
 * **執行期不拿它驗回應**（#3324）：用到 schema 值的只有測試，它對金樣向量 `uplink-result-vectors.json` 做嚴格解析。
 *
 * **這個檔只能以 `import type` 進瀏覽器**：web 的 eslint 擋以值的方式 import 它與 `zod`；wire 裡其他模組對它也只 `import type`，
 * zod 因此不進 web 的 bundle。
 *
 * 結果的外殼（`ok`／`value`／`error`、裸的 `{ accepted }`／`{ run_id }`、`slash.run` 的 `kind`）與錯誤碼照現況寫，不收斂（#3324）。
 * `value` 裡的實體（`SkillEntry`、`ModelCatalog`、`WireFeedbackItem`……）仍是各自模組的 interface，這裡的 schema 跟它們逐欄相等，
 * 由 `uplink-result-schema.test.ts` 釘住。物件一律嚴格，不收沒宣告的欄位。
 *
 * @module
 */

import { z } from 'zod';

import { GOAL_PHASES } from './goal.js';
import type { RpcMethod } from './protocol.js';
import { THREAD_ACTIVITY_KINDS } from './thread-management.js';

/** 嚴格（不收沒宣告的欄位）而且唯讀的物件：導出的型別跟原本手寫的一樣每格 `readonly`。 */
function obj<S extends z.core.$ZodLooseShape>(shape: S) {
  return z.strictObject(shape).readonly();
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

const accepted = obj({ accepted: z.literal(true) });
const runId = obj({ run_id: z.string() });

const threadNotFound = code('thread_not_found');

export const SlashDescriptorSchema = obj({
  name: z.string(),
  description: z.string(),
  input: obj({ hint: z.string(), attachments: z.boolean().optional() }).optional(),
  runWhileBusy: list(z.string()).optional(),
});

export const SkillEntrySchema = obj({
  name: z.string(),
  description: z.string(),
  whenToUse: z.string().optional(),
  path: z.string().optional(),
  modelInvocable: z.boolean(),
});

export const SubagentKindSchema = obj({ name: z.string(), description: z.string() });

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

export const WireFeedbackItemSchema = obj({
  messageId: z.string(),
  rating: z.enum(['positive', 'negative']),
  note: z.string().optional(),
  category: feedbackCategory.optional(),
  version: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const feedbackTargetNotFound = obj({
  code: z.literal('target-not-found'),
  messageId: z.string(),
});
const feedbackVersionConflict = obj({
  code: z.literal('version-conflict'),
  current: WireFeedbackItemSchema.nullable(),
});

export const GoalPauseStateSchema = obj({
  id: z.string(),
  revision: z.number(),
  phase: z.enum(GOAL_PHASES),
});

const fileStat = { path: z.string(), version: z.string(), bytes: z.number() };

export const DeliverableFileStatSchema = obj(fileStat);

export const DeliverableFilePageSchema = obj({
  ...fileStat,
  offset: z.number(),
  text: z.string(),
  lines: z.number(),
  eof: z.boolean(),
});

/** `deliverable.readBytes` 成功時 JSON 那一段的 `value`：位元組不在這裡，在表單的另一段（見 `deliverables.ts` 的 `encodeBinaryResult`）。 */
export const DeliverableBytesMetadataSchema = obj({
  ...fileStat,
  offset: z.number(),
  eof: z.boolean(),
});

const deliverableReadError = z.discriminatedUnion('code', [
  obj({
    code: z.enum([
      'deliverable/no-anchor',
      'deliverable/not-found',
      'deliverable/not-regular-file',
      'deliverable/not-text',
    ]),
    message: z.string(),
  }),
  obj({
    code: z.literal('deliverable/too-large'),
    message: z.string(),
    /** 被超過的那個上限（位元組）：頁的上限，或整檔的上限。產生處漏帶上限時是 `null`（handler 不編一個數字）。 */
    maxBytes: z.number().nullable(),
  }),
]);

export const ModelSelectionSchema = obj({
  modelId: z.string(),
  reasoningEffort: z.string().optional(),
});

export const ModelCatalogSchema = obj({
  default: ModelSelectionSchema,
  models: list(
    obj({
      id: z.string(),
      name: z.string(),
      description: z.string().optional(),
      reasoning: z
        .strictObject({
          efforts: list(
            obj({
              id: z.string(),
              name: z.string(),
              description: z.string().optional(),
            }),
          ),
          defaultEffort: z.string().optional(),
        })
        .optional(),
    }),
  ),
});

export const ModelSelectionStateSchema = obj({
  lastUsed: ModelSelectionSchema.nullable(),
  next: ModelSelectionSchema.nullable(),
});

const presetOption = obj({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
});

export const PermissionCatalogSchema = obj({
  options: list(presetOption),
  defaultOptions: list(presetOption),
  defaultPreset: z.string(),
});

const pinnedSet = obj({ pinnedThreadIds: list(z.string()) });
const archivedSet = obj({ archivedThreadIds: list(z.string()) });

/** 「方法 → 成功回應的 `result`」。少一支、多一支方法都編不過。 */
export const UPLINK_RESULT_SCHEMAS = {
  'run.start': runId,
  'input.respond': runId,
  'slash.list': obj({ commands: list(SlashDescriptorSchema) }),
  'slash.run': z.discriminatedUnion('kind', [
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
  'skill.list': obj({ skills: list(SkillEntrySchema) }),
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
        code('note-blank'),
        obj({
          code: z.literal('note-too-large'),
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
  'feedback.list': ok(obj({ items: list(WireFeedbackItemSchema) })),
  'feedback.record': ok(obj({ recorded: z.literal(true) })),
  'goal.pause': z.discriminatedUnion('ok', [
    ok(obj({ goal: GoalPauseStateSchema })),
    failed(
      z.discriminatedUnion('code', [
        /** 這條 thread 沒有目前的目標（沒建過或清掉了）。 */
        code('goal-not-found'),
        /** 帶來的 ref 過期（身分不同或修訂變了）；`current` 是現在的樣子，讓呼叫端不必再讀一次。 */
        obj({ code: z.literal('goal-stale'), current: GoalPauseStateSchema }),
        /** 目標不是 active（已經暫停、被擋住或完成了），沒有東西可暫停。 */
        obj({ code: z.literal('goal-not-active'), phase: z.enum(GOAL_PHASES) }),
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

/** 一支方法的 `result` 照宣告導出的型別。`deliverable.readBytes` 是 JSON 那一段的形狀（沒有 `data`）。 */
export type UplinkResultOf<M extends RpcMethod> = z.infer<(typeof UPLINK_RESULT_SCHEMAS)[M]>;
