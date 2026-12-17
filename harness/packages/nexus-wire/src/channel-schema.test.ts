import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import {
  ChannelEventSchema,
  InterruptPayloadSchema,
  LifecycleDataSchema,
  MessagesDataSchema,
  ToolsDataSchema,
} from './channel-schema.js';

interface Vector {
  readonly name: string;
  readonly frame: unknown;
}

interface Vectors {
  readonly description: string;
  readonly valid: readonly Vector[];
  readonly invalid: readonly Vector[];
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL('../channel-frame-vectors.json', import.meta.url), 'utf8'),
);

interface Variant {
  readonly label: string;
  readonly method: string;
  readonly schema: z.ZodType;
  readonly pick: (data: unknown) => unknown;
}

function labelOf(option: z.ZodType, key: string): string {
  const shape = (option as z.ZodObject).shape;
  const field = shape[key];
  if (field === undefined) return `（沒有 ${key}）`;
  return JSON.stringify(field.toJSONSchema());
}

function variantsOf(
  method: string,
  schema: { readonly options: readonly z.ZodType[] },
  key: string,
  pick: (data: unknown) => unknown = (data) => data,
): Variant[] {
  return schema.options.map((option, index) => ({
    label: `${method}[${String(index)}] ${key}=${labelOf(option, key)}`,
    method,
    schema: option,
    pick,
  }));
}

const VARIANTS: readonly Variant[] = [
  ...variantsOf('messages', MessagesDataSchema, 'event'),
  ...variantsOf('tools', ToolsDataSchema, 'event'),
  ...variantsOf('lifecycle', LifecycleDataSchema, 'event'),
  ...variantsOf('input.requested', InterruptPayloadSchema, 'kind', (data) =>
    typeof data === 'object' && data !== null ? (data as { payload?: unknown }).payload : undefined,
  ),
];

function uncovered(valid: readonly Vector[]): string[] {
  return VARIANTS.filter(
    (variant) =>
      !valid.some((vector) => {
        const frame = vector.frame as { method?: unknown; params?: { data?: unknown } };
        return (
          frame.method === variant.method &&
          variant.schema.safeParse(variant.pick(frame.params?.data)).success
        );
      }),
  ).map((variant) => variant.label);
}

describe('channel-frame-vectors.json', () => {
  it('有說明，每一筆都有名字、名字不重複', () => {
    expect(vectors.description.length).toBeGreaterThan(0);
    const names = [...vectors.valid, ...vectors.invalid].map((vector) => vector.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(vectors.valid.map((vector) => [vector.name, vector.frame] as const))(
    'valid「%s」照嚴格宣告整顆收',
    (_name, frame) => {
      const parsed = ChannelEventSchema.safeParse(frame);
      expect(parsed.error?.issues).toBeUndefined();
    },
  );

  it.each(vectors.invalid.map((vector) => [vector.name, vector.frame] as const))(
    'invalid「%s」整顆不收',
    (_name, frame) => {
      expect(ChannelEventSchema.safeParse(frame).success).toBe(false);
    },
  );

  it('宣告裡每個 channel 的每一種 data 都至少有一筆 valid', () => {
    expect(VARIANTS.map((variant) => variant.method)).toEqual([
      ...Array<string>(7).fill('messages'),
      ...Array<string>(5).fill('tools'),
      ...Array<string>(5).fill('lifecycle'),
      ...Array<string>(5).fill('input.requested'),
    ]);
    expect(uncovered(vectors.valid)).toEqual([]);
  });

  it('紅例：拿掉某一種唯一的那幾筆樣本，覆蓋檢查就點名它', () => {
    const withoutToolError = vectors.valid.filter((vector) => {
      const frame = vector.frame as { params: { data: { event?: unknown } } };
      return frame.params.data.event !== 'tool-error';
    });
    expect(uncovered(withoutToolError)).toEqual([expect.stringContaining('tools[4] event=')]);
    const withoutHostTool = vectors.valid.filter(
      (vector) => !JSON.stringify(vector.frame).includes('"host_tool"'),
    );
    expect(uncovered(withoutHostTool)).toEqual([
      expect.stringContaining('input.requested[3] kind='),
    ]);
  });

  it('紅例：任何一筆 valid 多帶一個宣告外的欄位就不收（信封、params、data 各層）', () => {
    for (const vector of vectors.valid) {
      const frame = structuredClone(vector.frame) as {
        extra?: unknown;
        params: { extra?: unknown; data: { extra?: unknown } };
      };
      expect(ChannelEventSchema.safeParse({ ...frame, extra: 1 }).success).toBe(false);
      expect(
        ChannelEventSchema.safeParse({ ...frame, params: { ...frame.params, extra: 1 } }).success,
      ).toBe(false);
      expect(
        ChannelEventSchema.safeParse({
          ...frame,
          params: { ...frame.params, data: { ...frame.params.data, extra: 1 } },
        }).success,
      ).toBe(false);
    }
  });
});
