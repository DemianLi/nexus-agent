/**
 * 上行 28 支命令的 `params`：**唯一的宣告**（[#4167](https://github.com/DemianLi/nexus-agent/issues/4167)），一支方法一個 zod schema
 * （{@link RPC_PARAM_SCHEMAS}）。
 *
 * {@link RpcParams} 由這裡用 `z.infer` 導出，各命令型別的 `params` 都是它那一格，client 送、handler 收都對它編譯。
 * **harness 收參數用這份宣告的鍵集擋未知欄位**：`protocol.ts` 的 `RPC_PARAM_KEYS` 與 `unknownParamKeys` 由這裡導出，
 * 多一格回 `invalid_argument`（上行嚴格，#3324 決定 8）；缺欄位與型別不對仍由各命令自己回錯，訊息不變。
 * 測試拿這份對金樣向量 `rpc-param-vectors.json` 做嚴格解析。
 *
 * 只有嚴格的一份：上行只有 harness 讀，不需要寬鬆的。物件不收沒宣告的欄位。`params` 裡的實體（`RunStartParams`、
 * `HostToolDeclaration`、`ModelSelection`……）仍是各自模組的 interface，跟這裡的 schema 逐欄相等，由 `rpc-param-schema.test.ts` 釘住。
 *
 * 有幾支命令的型別本來就沒有 `params`（`run.cancel`、`slash.list`、`skill.list`）：表上那一格是空物件，省略 `params` 照收，
 * 有給就要是物件、不能有任何欄位。
 *
 * @module
 */

import { z } from 'zod';

import { IMAGE_MEDIA_TYPES } from './attachments.js';
import type { RpcMethod } from './protocol.js';

/**
 * 送出的那一句怎麼進收件匣（[#710](https://github.com/DemianLi/nexus-agent/issues/710)），照 dsh `prompt` 的 `mode`
 * （`packages/api/session-controller/src/commands.ts:364`，`477b4f4`）：
 *
 * - `queue`（省略就是它）：排進 `next-turn`，等這一輪收掉再開新的一輪。
 * - `steer`：插話，排進 `next-step`，跑著的這一輪下一步就送進模型、不停。這一輪已經不收插話時（閒著、按了停止、
 *   正在收尾）同 dsh 改排 `next-turn`，照樣開一輪。
 */
export const RUN_START_MODES = ['queue', 'steer'] as const;

export type RunStartMode = (typeof RUN_START_MODES)[number];

function list<T extends z.ZodType>(item: T) {
  return z.array(item).readonly();
}

function obj<S extends z.core.$ZodLooseShape>(shape: S) {
  return z.strictObject(shape).readonly();
}

/** 沒有任何欄位。 */
const none = obj({});

/** 協定寫 `Record<string, unknown>` 的覆寫：這台 server 沒實作，見 `protocol.ts` 的 `RPC_PARAMS_NOT_IMPLEMENTED`。 */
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

/** core 的 `FEEDBACK_CATEGORIES`；兩邊相等由測試釘住（同 `uplink-result-schema.ts`）。 */
const feedbackCategory = z.enum([
  'task-result',
  'instruction-following',
  'product-interaction',
  'service-stability',
  'resource-cost',
  'security-privacy-permission',
  'other',
]);

const ModelSelectionSchema = obj({ modelId: z.string(), reasoningEffort: z.string().optional() });

const deliverableAt = { seq: z.number(), index: z.number(), offset: z.number().optional() };

/** 每支命令的 `params`。 */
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
  }),
  'subagent.interrupt': obj({ run_id: z.string() }),
  'subagent.list': none,
  'feedback.put': obj({
    messageId: z.string(),
    rating: z.enum(['positive', 'negative']),
    note: z.string().optional(),
    category: feedbackCategory.optional(),
    ifVersion: z.string().nullable(),
  }),
  'feedback.delete': obj({ messageId: z.string(), ifVersion: z.string() }),
  'feedback.list': none,
  'feedback.record': obj({
    text: z.string().optional(),
    category: feedbackCategory.optional(),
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

/** `params` 裡的實體（只給測試釘「跟各模組的 interface 逐欄相等」）。 */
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

/** 每支命令的 `params` 型別，由 {@link RPC_PARAM_SCHEMAS} 導出。 */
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
