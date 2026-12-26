import { z } from 'zod';

import { IMAGE_MEDIA_TYPES } from './attachments.js';
import { FeedbackCategorySchema } from './uplink-result-schema.js';
import type { RpcMethod } from './protocol.js';

/**
 * 送出的那一句怎麼進收件匣（[#710](https://github.com/DemianLi/nexus-agent/issues/710)）：
 *
 * - `queue`（省略就是它）：排進 `next-turn`，等這一輪收掉再開新的一輪。
 * - `steer`：插話，排進 `next-step`，跑著的這一輪下一步就送進模型、不停。這一輪已經不收插話時（閒著、按了停止、
 *   正在收尾）改排 `next-turn`，照樣開一輪。
 */
export const RUN_START_MODES = ['queue', 'steer'] as const;

export type RunStartMode = (typeof RUN_START_MODES)[number];

function list<T extends z.ZodType>(item: T) {
  return z.array(item).readonly();
}

function obj<S extends z.core.$ZodLooseShape>(shape: S) {
  return z.strictObject(shape).readonly();
}

const none = obj({});

const extensible = z.record(z.string(), z.unknown()).readonly();

const RunSendSchema = obj({ node: z.string(), input: z.unknown().optional() });

const GotoSchema = z.union([z.string(), RunSendSchema, list(z.union([z.string(), RunSendSchema]))]);

const PromptAttachmentSchema = z.discriminatedUnion('type', [
  obj({ type: z.literal('file'), receiptId: z.string() }),
  obj({
    type: z.literal('image'),
    mediaType: z.enum(IMAGE_MEDIA_TYPES),
    data: z.string(),
    name: z.string().optional(),
  }),
]);

const SubagentMentionSchema = obj({ kind: z.literal('subagent'), name: z.string() });

const PageContextSchema = obj({ label: z.string() });

/** 參數的 JSON Schema 本體：`type` 一定是 `object`，其餘關鍵字照收，由 harness 自己檢查。 */
const HostToolDeclarationSchema = obj({
  name: z.string(),
  description: z.string(),
  parameters: z.looseObject({ type: z.literal('object') }).readonly(),
});

const RunStartParamsSchema = obj({
  assistant_id: z.string(),
  input: z.unknown(),
  config: extensible.optional(),
  metadata: extensible.optional(),
  mode: z.enum(RUN_START_MODES).optional(),
  attachments: list(PromptAttachmentSchema).optional(),
  mention: SubagentMentionSchema.optional(),
  context: PageContextSchema.optional(),
  host_tools: list(HostToolDeclarationSchema).optional(),
  request_id: z.string().optional(),
  client_time_zone: z.string().optional(),
});

const overrides = {
  update: extensible.optional(),
  goto: GotoSchema.optional(),
  config: extensible.optional(),
  metadata: extensible.optional(),
};

const answer = {
  namespace: list(z.string()),
  interrupt_id: z.string(),
  response: z.unknown(),
};

const InputRespondOneSchema = obj({ ...answer, ...overrides });

const InputRespondManySchema = obj({ responses: list(obj(answer)), ...overrides });

const ModelSelectionSchema = obj({ modelId: z.string(), reasoningEffort: z.string().optional() });

const deliverableAt = { seq: z.number(), index: z.number(), offset: z.number().optional() };

export const RPC_PARAM_SCHEMAS = {
  'run.start': RunStartParamsSchema,
  'input.respond': z.union([InputRespondOneSchema, InputRespondManySchema]),
  'slash.list': none,
  'slash.run': obj({ line: z.string(), attachments: list(PromptAttachmentSchema).optional() }),
  'skill.list': none,
  'run.cancel': none,
  'queue.update': obj({
    item_id: z.string(),
    action: z.discriminatedUnion('kind', [
      obj({ kind: z.literal('edit'), text: z.string() }),
      obj({ kind: z.literal('remove') }),
      obj({ kind: z.literal('steer') }),
    ]),
  }),
  'subagent.send': obj({
    run_id: z.string(),
    text: z.string(),
    client_time_zone: z.string().optional(),
    message_id: z.string().optional(),
  }),
  'subagent.interrupt': obj({ run_id: z.string() }),
  'subagent.list': none,
  'feedback.put': obj({
    messageId: z.string(),
    rating: z.enum(['positive', 'negative']),
    note: z.string().optional(),
    category: FeedbackCategorySchema.optional(),
    ifVersion: z.string().nullable(),
  }),
  'feedback.delete': obj({ messageId: z.string(), ifVersion: z.string() }),
  'feedback.list': none,
  'feedback.record': obj({
    text: z.string().optional(),
    category: FeedbackCategorySchema.optional(),
  }),
  'goal.pause': obj({ goalId: z.string(), revision: z.number() }),
  'deliverable.read': obj({ ...deliverableAt, limit: z.number().optional() }),
  'deliverable.readBytes': obj({ ...deliverableAt, length: z.number().optional() }),
  'model.catalog': none,
  'model.select': ModelSelectionSchema,
  'permission.catalog': none,
  'thread.pin': none,
  'thread.unpin': none,
  'thread.archive': obj({ stopActivity: z.boolean().optional() }),
  'thread.unarchive': none,
  'thread.rename': obj({ title: z.string() }),
  'thread.fork': obj({ messageId: z.string() }),
  'thread.delete': none,
  'thread.restore': none,
} as const satisfies Record<RpcMethod, z.ZodType>;

export const RPC_PARAM_ENTITY_SCHEMAS = {
  RunStartParamsSchema,
  InputRespondOneSchema,
  InputRespondManySchema,
  RunSendSchema,
  PromptAttachmentSchema,
  SubagentMentionSchema,
  PageContextSchema,
  HostToolDeclarationSchema,
  ModelSelectionSchema,
};

export type RpcParams = {
  readonly [M in RpcMethod]: z.infer<(typeof RPC_PARAM_SCHEMAS)[M]>;
};

/**
 * 一支命令的 schema 收哪些頂層欄位，照宣告的順序；聯集（`input.respond` 的單一形與批次形）取各分支的聯集。
 * 不直接拿 zod 嚴格解析的 `unrecognized_keys`：聯集的其他欄位也錯時它包成 `invalid_union`，拆不出鍵名。
 */
export function paramKeysOf(schema: z.ZodType): readonly string[] {
  const inner = schema instanceof z.ZodReadonly ? schema.unwrap() : schema;
  if (inner instanceof z.ZodObject) return Object.keys(inner.shape);
  if (inner instanceof z.ZodUnion) {
    const keys = (inner.options as readonly z.ZodType[]).flatMap((option) => paramKeysOf(option));
    return [...new Set(keys)];
  }
  throw new TypeError('params 的 schema 要是物件或物件的聯集');
}
