import { readFileSync } from 'node:fs';

import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import type { PromptAttachment } from './attachments.js';
import type { InputRespondMany, InputRespondOne, RunSend, RunStartParams } from './envelope.js';
import type { HostToolDeclaration } from './host-tools.js';
import type { ModelSelection } from './model-selection.js';
import type { PageContext, RpcMethod, WireFeedbackCategory } from './protocol.js';
import { paramsDeclarationProblem, RPC_PARAM_KEYS, unknownParamKeys } from './protocol.js';
import {
  paramKeysOf,
  RPC_PARAM_ENTITY_SCHEMAS,
  RPC_PARAM_SCHEMAS,
  type RpcParams,
} from './rpc-param-schema.js';
import type { SubagentMention } from './subagent-list.js';

interface Vector {
  readonly name: string;
  readonly method: RpcMethod;
  readonly params: unknown;
}

interface Vectors {
  readonly description: string;
  readonly valid: readonly Vector[];
  readonly invalid: readonly Vector[];
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL('../rpc-param-vectors.json', import.meta.url), 'utf8'),
);

const METHODS = Object.keys(RPC_PARAM_SCHEMAS) as RpcMethod[];

function unwrap(schema: z.ZodType): z.ZodType {
  return schema instanceof z.ZodReadonly ? unwrap(schema.unwrap() as z.ZodType) : schema;
}

interface Branch {
  readonly label: string;
  readonly method: RpcMethod;
  readonly schema: z.ZodType;
}

function branchesOf(method: RpcMethod): Branch[] {
  const inner = unwrap(RPC_PARAM_SCHEMAS[method]);
  if (inner instanceof z.ZodUnion) {
    return (inner.options as readonly z.ZodType[]).map((schema) => ({
      label: `${method} ${paramKeysOf(schema)[0]}`,
      method,
      schema,
    }));
  }
  if (method === 'queue.update') {
    return ['edit', 'remove', 'steer'].map((kind) => ({
      label: `${method} ${kind}`,
      method,
      schema: RPC_PARAM_SCHEMAS[method].refine((params) => params.action.kind === kind),
    }));
  }
  return [{ label: method, method, schema: inner }];
}

const BRANCHES: readonly Branch[] = METHODS.flatMap(branchesOf);

function uncovered(valid: readonly Vector[]): string[] {
  return BRANCHES.filter(
    (branch) =>
      !valid.some(
        (vector) =>
          vector.method === branch.method && branch.schema.safeParse(vector.params).success,
      ),
  ).map((branch) => branch.label);
}

describe('rpc-param-vectors.json', () => {
  it('有說明，每一筆都有名字、名字不重複、方法在表上', () => {
    expect(vectors.description.length).toBeGreaterThan(0);
    const all = [...vectors.valid, ...vectors.invalid];
    const names = all.map((vector) => vector.name);
    expect(new Set(names).size).toBe(names.length);
    expect(all.filter((vector) => !METHODS.includes(vector.method))).toEqual([]);
  });

  it.each(vectors.valid.map((vector) => [vector.name, vector.method, vector.params] as const))(
    'valid「%s」照 %s 的嚴格宣告整顆收',
    (_name, method, params) => {
      expect(RPC_PARAM_SCHEMAS[method].safeParse(params).error?.issues).toBeUndefined();
    },
  );

  it.each(vectors.invalid.map((vector) => [vector.name, vector.method, vector.params] as const))(
    'invalid「%s」整顆不收',
    (_name, method, params) => {
      expect(RPC_PARAM_SCHEMAS[method].safeParse(params).success).toBe(false);
    },
  );

  it('表上 28 支方法、input.respond 的兩形、queue.update 的每個動作都至少有一筆 valid', () => {
    expect(METHODS).toHaveLength(28);
    expect(BRANCHES).toHaveLength(28 + 1 + 2);
    expect(uncovered(vectors.valid)).toEqual([]);
  });

  it('紅例：拿掉某支方法或某一形唯一的那幾筆，覆蓋檢查就點名它', () => {
    expect(uncovered(vectors.valid.filter((vector) => vector.method !== 'thread.fork'))).toEqual([
      'thread.fork',
    ]);
    const withoutBatch = vectors.valid.filter(
      (vector) => !(vector.method === 'input.respond' && 'responses' in (vector.params as object)),
    );
    expect(uncovered(withoutBatch)).toEqual(['input.respond responses']);
    const withoutRemove = vectors.valid.filter(
      (vector) => !JSON.stringify(vector.params).includes('"remove"'),
    );
    expect(uncovered(withoutRemove)).toEqual(['queue.update remove']);
  });

  it('紅例：任何一筆 valid 多帶一個宣告外的頂層欄位，宣告不收、harness 的閘門也點名它', () => {
    for (const vector of vectors.valid) {
      const params = { ...(vector.params as object), extra: 1 };
      expect(RPC_PARAM_SCHEMAS[vector.method].safeParse(params).success).toBe(false);
      expect(unknownParamKeys(vector.method, params)).toEqual(['extra']);
    }
  });
});

describe('harness 的未知欄位閘門由宣告導出', () => {
  it('每支方法收的鍵就是宣告的頂層欄位（扣掉沒實作的）', () => {
    for (const method of METHODS) {
      const declared = new Set(paramKeysOf(RPC_PARAM_SCHEMAS[method]));
      for (const key of RPC_PARAM_KEYS[method]) expect(declared.has(key)).toBe(true);
    }
    expect(RPC_PARAM_KEYS['input.respond']).toEqual([
      'namespace',
      'interrupt_id',
      'response',
      'responses',
    ]);
    expect(RPC_PARAM_KEYS['run.cancel']).toEqual([]);
  });

  it('paramKeysOf 只認物件與物件的聯集', () => {
    expect(() => paramKeysOf(z.string())).toThrow('params 的 schema 要是物件或物件的聯集');
  });
});

describe('harness 收下之前的最後一道：照嚴格宣告解析', () => {
  it('valid 向量都過', () => {
    for (const vector of vectors.valid) {
      expect(paramsDeclarationProblem(vector.method, vector.params)).toBeUndefined();
    }
  });

  it('invalid 向量都有一句話', () => {
    for (const vector of vectors.invalid) {
      expect(paramsDeclarationProblem(vector.method, vector.params)).toMatch(/^\S+ /);
    }
  });

  it('巢狀物件裡多的欄位寫出從 params 起的路徑', () => {
    expect(
      paramsDeclarationProblem('queue.update', {
        item_id: 'q-1',
        action: { kind: 'remove', text: 'x', bogus: 1 },
      }),
    ).toBe(
      'queue.update 不收這些欄位："action.text"、"action.bogus"（拼錯欄位名，或客戶端與這台 server 的版本對不上）',
    );
    expect(
      paramsDeclarationProblem('run.start', {
        assistant_id: 'agent',
        input: 'hi',
        attachments: [{ type: 'file', receiptId: 'r', size: 3 }],
      }),
    ).toBe(
      'run.start 不收這些欄位："attachments.0.size"（拼錯欄位名，或客戶端與這台 server 的版本對不上）',
    );
  });

  it('不是多欄位的只指位置、不帶值', () => {
    expect(paramsDeclarationProblem('goal.pause', { goalId: 'g-1', revision: 'secret-3' })).toBe(
      'goal.pause 的 params 在 "revision" 不合協定的宣告',
    );
    expect(paramsDeclarationProblem('run.cancel', null)).toBe(
      'run.cancel 的 params 不合協定的宣告',
    );
  });

  it('聯集的分支都不合時不列別的分支不收的欄位', () => {
    expect(
      paramsDeclarationProblem('input.respond', {
        namespace: [],
        interrupt_id: 'i-1',
        response: 1,
        responses: [],
        extra: 1,
      }),
    ).toBe('input.respond 的 params 不合協定的宣告');
  });
});

describe('params 裡的實體：宣告跟各模組的 interface 逐欄相等', () => {
  type Infer<K extends keyof typeof RPC_PARAM_ENTITY_SCHEMAS> = z.infer<
    (typeof RPC_PARAM_ENTITY_SCHEMAS)[K]
  >;

  it('wire 自己的', () => {
    expectTypeOf<
      Pick<Infer<'RunStartParamsSchema'>, keyof RunStartParams>
    >().toEqualTypeOf<RunStartParams>();
    expectTypeOf<Infer<'InputRespondOneSchema'>>().toEqualTypeOf<InputRespondOne>();
    expectTypeOf<Infer<'InputRespondManySchema'>>().toEqualTypeOf<InputRespondMany>();
    expectTypeOf<Infer<'RunSendSchema'>>().toEqualTypeOf<RunSend>();
    expectTypeOf<Infer<'PromptAttachmentSchema'>>().toEqualTypeOf<PromptAttachment>();
    expectTypeOf<Infer<'SubagentMentionSchema'>>().toEqualTypeOf<SubagentMention>();
    expectTypeOf<Infer<'HostToolDeclarationSchema'>>().toEqualTypeOf<HostToolDeclaration>();
    expectTypeOf<Infer<'ModelSelectionSchema'>>().toEqualTypeOf<ModelSelection>();
  });

  it('wire 的跟 core 的是同一個形狀（頁面脈絡、回饋分類）', () => {
    expectTypeOf<Infer<'PageContextSchema'>>().toEqualTypeOf<PageContext>();
    expectTypeOf<
      NonNullable<RpcParams['feedback.put']['category']>
    >().toEqualTypeOf<WireFeedbackCategory>();
  });
});
