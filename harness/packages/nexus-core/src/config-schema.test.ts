import { declareSubmitChecks } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { configToJsonSchema } from './config-schema.js';

describe('configToJsonSchema', () => {
  it('沒有 Config：absent，欄位未知，不是禁止設定', () => {
    expect(configToJsonSchema(undefined)).toEqual({
      status: 'absent',
      schema: undefined,
      losses: [],
      submitChecks: [],
    });
  });

  it('普通的 strictObject：complete，輸入的形狀——有預設值的欄位不是必填，未知欄位不收，說明帶著', () => {
    const result = configToJsonSchema(
      z.strictObject({
        name: z.string().min(1).describe('名字'),
        retries: z.number().int().min(0).default(3),
        mode: z.enum(['a', 'b']).optional(),
      }),
    );
    expect(result.status).toBe('complete');
    expect(result.losses).toEqual([]);
    expect(result.schema).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, description: '名字' },
        // `.int()` 在 zod 裡帶安全整數的上界，照實輸出。
        retries: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 3 },
        mode: { type: 'string', enum: ['a', 'b'] },
      },
      required: ['name'],
      additionalProperties: false,
    });
    // 一份文件只在根上宣告一次 `$schema`，單顆的不帶。
    expect(result.schema).not.toHaveProperty('$schema');
  });

  it('內建的檢查（min／max／regex）轉得出來，不算不完整', () => {
    const result = configToJsonSchema(
      z.strictObject({ id: z.string().regex(/^[a-z]+$/), n: z.number().max(5) }),
    );
    expect(result.status).toBe('complete');
  });

  const cases: readonly [string, z.ZodType, string, readonly string[]][] = [
    ['refine', z.strictObject({ a: z.string().refine((v) => v.length > 1) }), 'refine', ['a']],
    [
      'superRefine',
      z.strictObject({ a: z.string().superRefine(() => undefined) }),
      'refine',
      ['a'],
    ],
    ['custom', z.strictObject({ a: z.custom<string>(() => true) }), 'custom', ['a']],
    ['transform', z.strictObject({ a: z.string().transform((v) => v.length) }), 'transform', ['a']],
    ['preprocess', z.strictObject({ a: z.preprocess((v) => v, z.string()) }), 'preprocess', ['a']],
    ['pipe', z.strictObject({ a: z.string().pipe(z.string().min(2)) }), 'pipe', ['a']],
    [
      '不分帶不帶檢查：不做任何事的 transform 也標',
      z.strictObject({ a: z.string().transform((v) => v) }),
      'transform',
      ['a'],
    ],
    ['根上的 refine', z.strictObject({ a: z.string() }).refine(() => true), 'refine', []],
    [
      '包在 optional／default／array／union 底下也找得到',
      z.strictObject({
        a: z
          .array(
            z.union([
              z.string(),
              z
                .string()
                .refine(() => true)
                .default('x'),
            ]),
          )
          .optional(),
      }),
      'refine',
      ['a', '[]'],
    ],
    [
      'record 的值',
      z.strictObject({
        a: z.record(
          z.string(),
          z.string().transform((v) => v),
        ),
      }),
      'transform',
      ['a', '{}'],
    ],
    ['函式型別', z.strictObject({ a: z.function() }), 'unrepresentable', ['a']],
  ];
  it.each(cases)('%s：partial，而且指名種類與位置', (_name, schema, kind, path) => {
    const result = configToJsonSchema(schema);
    expect(result.status).toBe('partial');
    expect(result.losses).toContainEqual({ kind, path });
    // partial 的輸出仍然是一份可用的文件。
    expect(result.schema).toBeDefined();
  });

  it('refine 只是被丟掉的檢查：輸出的 schema 比真正的驗證寬，所以一定要標', () => {
    const schema = z.strictObject({ a: z.string().refine((v) => v.length > 5) });
    // 對照組：zod 自己不會講。
    expect(z.toJSONSchema(schema, { io: 'input' })).not.toHaveProperty('properties.a.minLength');
    expect(configToJsonSchema(schema).status).toBe('partial');
  });

  it('每一處都報，不是只報第一處', () => {
    const result = configToJsonSchema(
      z.strictObject({
        a: z.string().refine(() => true),
        b: z.string().transform((v) => v),
        c: z.strictObject({ d: z.custom<number>(() => true) }),
      }),
    );
    expect(result.losses).toEqual([
      { kind: 'refine', path: ['a'] },
      { kind: 'transform', path: ['b'] },
      { kind: 'custom', path: ['c', 'd'] },
    ]);
  });

  it('自我參照（lazy）不會無窮遞迴', () => {
    type Node = { child?: Node | undefined; v: string };
    const node: z.ZodType<Node> = z.lazy(() =>
      z.strictObject({ child: node.optional(), v: z.string().refine(() => true) }),
    );
    const result = configToJsonSchema(z.strictObject({ root: node }));
    expect(result.status).toBe('partial');
    expect(result.losses.filter((loss) => loss.kind === 'refine')).toHaveLength(1);
  });

  describe('提交時才查的宣告（#3614）', () => {
    it('宣告過的 refine：仍是 partial、losses 照列，submitChecks 列出位置與說明；JSON Schema 不帶宣告', () => {
      const result = configToJsonSchema(
        z.strictObject({
          range: z
            .strictObject({ low: z.number(), high: z.number() })
            .refine((value) => value.low <= value.high)
            .meta(declareSubmitChecks('low 不大於 high'))
            .optional(),
          text: z
            .string()
            .refine((value) => value.trim() !== '')
            .refine((value) => value.length < 9)
            .meta(declareSubmitChecks('不能是空白', '少於 9 個字')),
        }),
      );
      expect(result.status).toBe('partial');
      expect(result.losses).toEqual([
        { kind: 'refine', path: ['range'] },
        { kind: 'refine', path: ['text'] },
        { kind: 'refine', path: ['text'] },
      ]);
      expect(result.submitChecks).toEqual([
        { path: ['range'], description: 'low 不大於 high' },
        { path: ['text'], description: '不能是空白' },
        { path: ['text'], description: '少於 9 個字' },
      ]);
      expect(JSON.stringify(result.schema)).not.toContain('nexusSubmitChecks');
      expect(JSON.stringify(result.schema)).not.toContain('不能是空白');
    });

    it('按節點算數量：宣告之後再接的 refine 繼承了 meta，照樣不算宣告過', () => {
      const declared = z
        .string()
        .refine(() => true)
        .meta(declareSubmitChecks('一條'));
      const result = configToJsonSchema(z.strictObject({ a: declared.refine(() => true) }));
      expect(result.losses).toEqual([
        { kind: 'refine', path: ['a'] },
        { kind: 'refine', path: ['a'] },
      ]);
      expect(result.submitChecks).toEqual([{ path: ['a'], description: '一條' }]);
    });

    it('宣告只抵 refine：custom、transform 與沒有回呼的節點不產生宣告；空說明不算', () => {
      const result = configToJsonSchema(
        z.strictObject({
          a: z.custom<number>(() => true).meta(declareSubmitChecks('x')),
          b: z
            .string()
            .transform((v) => v)
            .meta(declareSubmitChecks('x')),
          c: z.string().meta(declareSubmitChecks('x')),
          d: z
            .string()
            .refine(() => true)
            .meta(declareSubmitChecks('')),
        }),
      );
      expect(result.submitChecks).toEqual([]);
      expect(result.losses).toEqual([
        { kind: 'custom', path: ['a'] },
        { kind: 'transform', path: ['b'] },
        { kind: 'refine', path: ['d'] },
      ]);
    });

    it('宣告在別的節點上不抵這個節點', () => {
      const result = configToJsonSchema(
        z.strictObject({
          a: z.string().meta(declareSubmitChecks('x')),
          b: z.string().refine(() => true),
        }),
      );
      expect(result.submitChecks).toEqual([]);
    });
  });

  describe('pattern 的可攜檢查（#1560 N0043）', () => {
    const one = (regex: RegExp) =>
      configToJsonSchema(z.strictObject({ a: z.string().regex(regex) }));
    const patternOf = (result: ReturnType<typeof configToJsonSchema>, key = 'a'): unknown =>
      ((result.schema?.['properties'] as Record<string, Record<string, unknown>> | undefined)?.[
        key
      ] ?? {})['pattern'];

    it('不可攜的（`.` 在兩種語意下吃的字元不同）：partial、記一筆 pattern、schema 不帶那條 pattern', () => {
      const result = one(/^.$/);
      expect(result.status).toBe('partial');
      expect(result.losses).toEqual([{ kind: 'pattern', path: ['a'] }]);
      expect(result.schema).toBeDefined();
      expect(patternOf(result)).toBeUndefined();
    });

    it('可攜的（ASCII 字元類、有界量詞、錨點）：complete，pattern 原樣保留——mcp 的 serverName 就是這一種', () => {
      const result = one(/^[A-Za-z0-9_-]{1,32}$/);
      expect(result.status).toBe('complete');
      expect(result.losses).toEqual([]);
      expect(patternOf(result)).toBe('^[A-Za-z0-9_-]{1,32}$');
    });

    it('旗標只收空或 u：`i` 不可攜，`u` 直接可攜', () => {
      expect(one(/^a$/i).status).toBe('partial');
      expect(patternOf(one(/^a$/i))).toBeUndefined();
      const unicode = one(/^.$/u);
      expect(unicode.status).toBe('complete');
      expect(patternOf(unicode)).toBe('^.$');
    });

    it('同一個欄位兩條 regex：只拿掉不可攜的那條，可攜的留在 allOf', () => {
      const result = configToJsonSchema(
        z.strictObject({
          a: z
            .string()
            .regex(/^.$/)
            .regex(/^[a-z]+$/),
        }),
      );
      expect(result.status).toBe('partial');
      expect(result.losses).toEqual([{ kind: 'pattern', path: ['a'] }]);
      const a = (result.schema?.['properties'] as Record<string, Record<string, unknown>>)['a'];
      expect(a?.['allOf']).toEqual([{ pattern: '^[a-z]+$' }]);
    });

    it('藏在 optional／default／陣列元素裡的也找得到，路徑照既有規則', () => {
      const result = configToJsonSchema(
        z.strictObject({
          a: z.string().regex(/^.$/).optional(),
          b: z.string().regex(/^.$/).default('x'),
          c: z.array(z.string().regex(/^.$/)),
        }),
      );
      expect(result.losses).toEqual([
        { kind: 'pattern', path: ['a'] },
        { kind: 'pattern', path: ['b'] },
        { kind: 'pattern', path: ['c', '[]'] },
      ]);
      expect(JSON.stringify(result.schema)).not.toContain('"pattern"');
    });
  });
});
