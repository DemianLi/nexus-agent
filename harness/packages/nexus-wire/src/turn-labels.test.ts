import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import {
  MAX_ACTIVE_TOPICS_BYTES,
  MAX_LISTED_TOPICS,
  MAX_TURN_TOPICS,
  resolveTopicIds,
  topicLabelKey,
  TurnLabelCorrectSchema,
  TurnTopicActionSchema,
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

  it('停用與併掉的不算使用中的上限，整份另有上限', () => {
    const list = (active: number, disabled: number) =>
      Array.from({ length: active + disabled }, (_, index) => ({
        id: `t${String(index)}`,
        label: '甲',
        ...(index >= active && { disabled: true as const }),
      }));
    const put = (topics: unknown) =>
      TurnTopicsPutSchema.safeParse({ ifVersion: 1, topics }).success;
    expect(put(list(MAX_TURN_TOPICS, MAX_LISTED_TOPICS - MAX_TURN_TOPICS))).toBe(true);
    expect(put(list(MAX_TURN_TOPICS, MAX_LISTED_TOPICS - MAX_TURN_TOPICS + 1))).toBe(false);
    expect(put(list(MAX_TURN_TOPICS + 1, 0))).toBe(false);
  });

  it('使用中的清單超過位元組上限不收、剛好收；停用的不算；讀檔不查', () => {
    const size = (topics: readonly { id: string; label: string }[]) =>
      Buffer.byteLength(JSON.stringify(topics));
    const topics = Array.from({ length: 40 }, (_, index) => ({
      id: `t${String(index)}`,
      label: '甲'.repeat(60),
    }));
    topics.push({ id: 'pad', label: 'a' });
    const room = MAX_ACTIVE_TOPICS_BYTES - size(topics);
    expect(room).toBeGreaterThan(0);
    topics[topics.length - 1] = { id: 'pad', label: 'a'.repeat(1 + room) };
    expect(size(topics)).toBe(MAX_ACTIVE_TOPICS_BYTES);
    const over = [...topics.slice(0, -1), { id: 'pad', label: 'a'.repeat(2 + room) }];
    const put = (body: unknown) =>
      TurnTopicsPutSchema.safeParse({ ifVersion: 1, topics: body }).success;
    expect(put(topics)).toBe(true);
    expect(put(over)).toBe(false);
    expect(put([...topics, { id: 'off', label: '停'.repeat(100), disabled: true }])).toBe(true);
    expect(TurnTopicListSchema.safeParse({ version: 1, topics: over }).success).toBe(true);
  });

  it('併掉的 id 換成併入的那一個、只算一次；解除合併各自回來；不認得的原樣', () => {
    const merged = [
      { id: 'a', label: '甲', mergedInto: 'b' },
      { id: 'b', label: '乙' },
    ];
    expect(resolveTopicIds(merged, ['a', 'b'])).toEqual(['b']);
    expect(resolveTopicIds(merged, ['a', 'other', 'gone'])).toEqual(['b', 'other', 'gone']);
    expect(resolveTopicIds([{ id: 'a', label: '甲' }, merged[1]!], ['a', 'b'])).toEqual(['a', 'b']);
  });
});

describe('一次一個動作的本文', () => {
  const topic = { id: 'a', label: '甲' };

  it('五種動作各帶各的格，名稱去頭尾空白；多一格、少一格都不收', () => {
    expect(TurnTopicActionSchema.parse({ action: 'add', label: ' 甲 ' })).toEqual({
      action: 'add',
      label: '甲',
    });
    for (const good of [
      { action: 'rename', topic, label: '乙' },
      { action: 'disable', topic },
      { action: 'restore', topic: { ...topic, disabled: true } },
      { action: 'unmerge', topic: { ...topic, mergedInto: 'b' } },
      { action: 'merge', topic, into: { id: 'b', label: '乙' } },
    ]) {
      expect(TurnTopicActionSchema.safeParse(good).success, good.action).toBe(true);
      expect(TurnTopicActionSchema.safeParse({ ...good, more: 1 }).success).toBe(false);
    }
    expect(TurnTopicActionSchema.safeParse({ action: 'merge', topic }).success).toBe(false);
    expect(TurnTopicActionSchema.safeParse({ action: 'disable', topic: { id: 'a' } }).success).toBe(
      false,
    );
  });

  it('名稱比對不分全形半形、大小寫與頭尾空白', () => {
    expect(topicLabelKey(' ＩＴ ')).toBe(topicLabelKey('it'));
    expect(topicLabelKey('請假')).not.toBe(topicLabelKey('請 假'));
  });

  it('看不見的字元不算：夾在中間、頭尾的都一樣，整個看不見的是空字串', () => {
    for (const hidden of ['\u200B', '\u200D', '\uFEFF', '\u00AD', '\u202E', '\u3164']) {
      expect(topicLabelKey(`請${hidden}假`)).toBe(topicLabelKey('請假'));
      expect(topicLabelKey(`${hidden} 請假 ${hidden}`)).toBe(topicLabelKey('請假'));
      expect(topicLabelKey(hidden)).toBe('');
    }
  });
});
