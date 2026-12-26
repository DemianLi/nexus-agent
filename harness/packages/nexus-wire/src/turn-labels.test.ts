import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import {
  MAX_TURN_TOPICS,
  TurnLabelCorrectSchema,
  TurnTopicListSchema,
  TurnTopicsPutSchema,
} from './turn-labels.js';

const SCHEMAS = { TurnTopicListSchema, TurnTopicsPutSchema, TurnLabelCorrectSchema } as const;

type SchemaName = keyof typeof SCHEMAS;

interface Vector {
  readonly name: string;
  readonly schema: SchemaName;
  readonly body: unknown;
}

const vectors: { readonly valid: readonly Vector[]; readonly invalid: readonly Vector[] } =
  JSON.parse(readFileSync(new URL('../turn-label-vectors.json', import.meta.url), 'utf8'));

function parse(vector: Vector): ReturnType<z.ZodType['safeParse']> {
  return SCHEMAS[vector.schema].safeParse(vector.body);
}

describe('turn-labels 的本文宣告（#3950）', () => {
  it.each(vectors.valid.map((vector) => [vector.name, vector] as const))('收：%s', (_, vector) => {
    expect(parse(vector).success).toBe(true);
  });

  it.each(vectors.invalid.map((vector) => [vector.name, vector] as const))(
    '不收：%s',
    (_, vector) => {
      expect(parse(vector).success).toBe(false);
    },
  );

  it('三種本文各至少一筆 valid 向量', () => {
    for (const name of Object.keys(SCHEMAS)) {
      expect(vectors.valid.some((vector) => vector.schema === name)).toBe(true);
    }
  });

  it('清單超過上限不收、剛好上限收', () => {
    const topics = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ id: `t${String(index)}`, label: '甲' }));
    expect(
      TurnTopicsPutSchema.safeParse({ ifVersion: 1, topics: topics(MAX_TURN_TOPICS) }).success,
    ).toBe(true);
    expect(
      TurnTopicsPutSchema.safeParse({ ifVersion: 1, topics: topics(MAX_TURN_TOPICS + 1) }).success,
    ).toBe(false);
  });
});
