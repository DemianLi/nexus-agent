import { readFileSync } from 'node:fs';

import type { CommandDescriptor } from '@nexus/core/src/commands.ts';
import type { MessageFeedbackItem } from '@nexus/core/src/feedback.ts';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import type { DeliverableBytes, DeliverableFilePage, DeliverableFileStat } from './deliverables.js';
import type { GoalPauseState } from './goal.js';
import type { ModelCatalog, ModelSelection, ModelSelectionState } from './model-selection.js';
import type { PermissionCatalog } from './permission-presets.js';
import type { RpcMethod, SkillEntry, SlashDescriptor, WireFeedbackItem } from './protocol.js';
import type { SubagentKind } from './subagent-list.js';
import {
  DeliverableBytesMetadataSchema,
  DeliverableFilePageSchema,
  DeliverableFileStatSchema,
  GoalPauseStateSchema,
  ModelCatalogSchema,
  ModelSelectionSchema,
  ModelSelectionStateSchema,
  PermissionCatalogSchema,
  SkillEntrySchema,
  SlashDescriptorSchema,
  SubagentKindSchema,
  UPLINK_RESULT_SCHEMAS,
  WireFeedbackItemSchema,
} from './uplink-result-schema.js';

interface Vector {
  readonly name: string;
  readonly method: RpcMethod;
  readonly result: unknown;
}

interface Vectors {
  readonly description: string;
  readonly valid: readonly Vector[];
  readonly invalid: readonly Vector[];
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL('../uplink-result-vectors.json', import.meta.url), 'utf8'),
);

const METHODS = Object.keys(UPLINK_RESULT_SCHEMAS) as RpcMethod[];

function unwrap(schema: z.ZodType): z.ZodType {
  return schema instanceof z.ZodReadonly ? unwrap(schema.unwrap() as z.ZodType) : schema;
}

function optionsOf(schema: z.ZodType): z.ZodType[] {
  const inner = unwrap(schema);
  return inner instanceof z.ZodUnion
    ? (inner.options as readonly z.ZodType[]).flatMap(optionsOf)
    : [inner];
}

function shapeOf(schema: z.ZodType): Record<string, z.ZodType> {
  const inner = unwrap(schema);
  if (!(inner instanceof z.ZodObject)) throw new TypeError('宣告的分支不是物件');
  return inner.shape as Record<string, z.ZodType>;
}

function valuesOf(schema: z.ZodType): string[] {
  const inner = unwrap(schema);
  if (inner instanceof z.ZodLiteral) return [...inner.values].map(String);
  if (inner instanceof z.ZodEnum) return (inner.options as readonly string[]).map(String);
  throw new TypeError('判別欄位不是字面值');
}

interface Branch {
  readonly label: string;
  readonly method: RpcMethod;
  readonly schema: z.ZodType;
}

/** 一支方法的分支：每個成功的形狀一支（`value` 是分支聯集時逐支拆開，如 `slash.run` 的 `kind`），失敗的每個錯誤碼各一支（`deliverable_*` 那幾個合成一格宣告的也逐碼拆開）。 */
function branchesOf(method: RpcMethod): Branch[] {
  return optionsOf(UPLINK_RESULT_SCHEMAS[method]).flatMap((option) => {
    const shape = shapeOf(option);
    if (shape.ok !== undefined && valuesOf(shape.ok).includes('false')) {
      return optionsOf(shape.error!).flatMap((error) => {
        const errorShape = shapeOf(error);
        return valuesOf(errorShape.code!).map((code) => ({
          label: `${method} error ${code}`,
          method,
          schema: z.strictObject({
            ok: z.literal(false),
            error: z.strictObject({ ...errorShape, code: z.literal(code) }),
          }),
        }));
      });
    }
    const values = shape.value === undefined ? [] : optionsOf(shape.value);
    if (values.length > 1) {
      return values.map((value) => ({
        label: `${method} kind=${valuesOf(shapeOf(value).kind!).join('|')}`,
        method,
        schema: z.strictObject({ ok: z.literal(true), value }),
      }));
    }
    return [{ label: `${method} ok`, method, schema: option }];
  });
}

const BRANCHES: readonly Branch[] = METHODS.flatMap(branchesOf);

function uncovered(valid: readonly Vector[]): string[] {
  return BRANCHES.filter(
    (branch) =>
      !valid.some(
        (vector) =>
          vector.method === branch.method && branch.schema.safeParse(vector.result).success,
      ),
  ).map((branch) => branch.label);
}

describe('uplink-result-vectors.json', () => {
  it('有說明，每一筆都有名字、名字不重複、方法在表上', () => {
    expect(vectors.description.length).toBeGreaterThan(0);
    const all = [...vectors.valid, ...vectors.invalid];
    const names = all.map((vector) => vector.name);
    expect(new Set(names).size).toBe(names.length);
    expect(all.filter((vector) => !METHODS.includes(vector.method))).toEqual([]);
  });

  it.each(vectors.valid.map((vector) => [vector.name, vector.method, vector.result] as const))(
    'valid「%s」照 %s 的嚴格宣告整顆收',
    (_name, method, result) => {
      expect(UPLINK_RESULT_SCHEMAS[method].safeParse(result).error?.issues).toBeUndefined();
    },
  );

  it.each(vectors.invalid.map((vector) => [vector.name, vector.method, vector.result] as const))(
    'invalid「%s」整顆不收',
    (_name, method, result) => {
      expect(UPLINK_RESULT_SCHEMAS[method].safeParse(result).success).toBe(false);
    },
  );

  it('表上每支方法的每個成功形狀與每個錯誤碼都至少有一筆 valid', () => {
    const counts = Object.fromEntries(
      METHODS.map((method) => [method, BRANCHES.filter((b) => b.method === method).length]),
    );
    expect(counts).toEqual({
      'run.start': 1,
      'input.respond': 1,
      'slash.list': 1,
      'slash.run': 3,
      'skill.list': 1,
      'run.cancel': 1,
      'queue.update': 1,
      'subagent.send': 1,
      'subagent.interrupt': 1,
      'subagent.list': 1,
      'feedback.put': 5,
      'feedback.delete': 3,
      'feedback.list': 2,
      'feedback.record': 2,
      'goal.pause': 4,
      'deliverable.read': 6,
      'deliverable.readBytes': 6,
      'model.catalog': 1,
      'model.select': 2,
      'permission.catalog': 1,
      'thread.pin': 3,
      'thread.unpin': 1,
      'thread.archive': 3,
      'thread.unarchive': 1,
      'thread.rename': 3,
      'thread.fork': 3,
      'thread.delete': 4,
      'thread.restore': 5,
    });
    expect(uncovered(vectors.valid)).toEqual([]);
  });

  it('紅例：拿掉某個碼或某支方法唯一的那幾筆，覆蓋檢查就點名它', () => {
    const withoutRestoreExpired = vectors.valid.filter(
      (vector) => !JSON.stringify(vector.result).includes('"restore_expired"'),
    );
    expect(uncovered(withoutRestoreExpired)).toEqual(['thread.restore error restore_expired']);
    const withoutNotText = vectors.valid.filter(
      (vector) =>
        !(
          vector.method === 'deliverable.readBytes' &&
          JSON.stringify(vector.result).includes('"deliverable_not_text"')
        ),
    );
    expect(uncovered(withoutNotText)).toEqual(['deliverable.readBytes error deliverable_not_text']);
    const withoutQueueUpdate = vectors.valid.filter((vector) => vector.method !== 'queue.update');
    expect(uncovered(withoutQueueUpdate)).toEqual(['queue.update ok']);
  });

  it('紅例：任何一筆 valid 多帶一個宣告外的欄位就不收（result、value、error 各層）', () => {
    for (const vector of vectors.valid) {
      const schema = UPLINK_RESULT_SCHEMAS[vector.method];
      const result = vector.result as { value?: object; error?: object };
      expect(schema.safeParse({ ...result, extra: 1 }).success).toBe(false);
      if (result.value !== undefined) {
        expect(schema.safeParse({ ...result, value: { ...result.value, extra: 1 } }).success).toBe(
          false,
        );
      }
      if (result.error !== undefined) {
        expect(schema.safeParse({ ...result, error: { ...result.error, extra: 1 } }).success).toBe(
          false,
        );
      }
    }
  });
});

describe('value 裡的實體：宣告跟各模組的 interface 逐欄相等', () => {
  it('wire 自己的', () => {
    expectTypeOf<z.infer<typeof SkillEntrySchema>>().toEqualTypeOf<SkillEntry>();
    expectTypeOf<z.infer<typeof SubagentKindSchema>>().toEqualTypeOf<SubagentKind>();
    expectTypeOf<z.infer<typeof GoalPauseStateSchema>>().toEqualTypeOf<GoalPauseState>();
    expectTypeOf<z.infer<typeof DeliverableFileStatSchema>>().toEqualTypeOf<DeliverableFileStat>();
    expectTypeOf<z.infer<typeof DeliverableFilePageSchema>>().toEqualTypeOf<DeliverableFilePage>();
    expectTypeOf<z.infer<typeof DeliverableBytesMetadataSchema>>().toEqualTypeOf<
      Omit<DeliverableBytes, 'data'>
    >();
    expectTypeOf<z.infer<typeof ModelSelectionSchema>>().toEqualTypeOf<ModelSelection>();
    expectTypeOf<z.infer<typeof ModelCatalogSchema>>().toEqualTypeOf<ModelCatalog>();
    expectTypeOf<z.infer<typeof ModelSelectionStateSchema>>().toEqualTypeOf<ModelSelectionState>();
    expectTypeOf<z.infer<typeof PermissionCatalogSchema>>().toEqualTypeOf<PermissionCatalog>();
  });

  it('wire 的跟 core 的是同一個形狀（slash 的命令描述、一則評分）', () => {
    expectTypeOf<SlashDescriptor>().toEqualTypeOf<CommandDescriptor>();
    expectTypeOf<z.infer<typeof SlashDescriptorSchema>>().toEqualTypeOf<CommandDescriptor>();
    expectTypeOf<WireFeedbackItem>().toEqualTypeOf<MessageFeedbackItem>();
    expectTypeOf<z.infer<typeof WireFeedbackItemSchema>>().toEqualTypeOf<MessageFeedbackItem>();
  });
});
