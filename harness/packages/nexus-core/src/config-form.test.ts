import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { configFields } from './config-form.js';
import { configToJsonSchema } from './config-schema.js';

const fieldsOf = (config: z.ZodType | undefined) => configFields(configToJsonSchema(config).schema);

describe('configFields', () => {
  it('每欄帶名字、型別、預設值、說明、是否必填', () => {
    const config = z.strictObject({
      name: z.string().describe('名字'),
      rounds: z.number().int().default(3),
      git: z.string().nullable().optional(),
    });
    expect(fieldsOf(config)).toStrictEqual([
      { name: 'name', type: 'string', description: '名字', required: true },
      { name: 'rounds', type: 'integer', default: 3, required: false },
      { name: 'git', type: 'string|null', required: false },
    ]);
  });

  it('物件與聯集只記型別；講不出來的是 unknown', () => {
    const config = z.strictObject({
      nested: z.strictObject({ a: z.string() }).optional(),
      either: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('a') }),
        z.strictObject({ kind: z.literal('b') }),
      ]),
      anything: z.custom<number>().optional(),
    });
    expect(fieldsOf(config).map(({ name, type }) => [name, type])).toEqual([
      ['nested', 'object'],
      ['either', 'object'],
      ['anything', 'unknown'],
    ]);
  });

  it('anyOf 的聯集用 | 接起各支的型別，重複的只寫一次', () => {
    const config = z.strictObject({
      value: z.union([z.string(), z.number(), z.string().min(1)]),
    });
    expect(fieldsOf(config).map((field) => field.type)).toEqual(['string|number']);
  });

  it('沒宣告設定、或沒有欄位：空清單', () => {
    expect(fieldsOf(undefined)).toEqual([]);
    expect(fieldsOf(z.strictObject({}))).toEqual([]);
  });
});
