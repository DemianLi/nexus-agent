import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LOOSE_THREAD_SUMMARY_SCHEMA, ThreadSummarySchema } from './thread-summary-schema.js';
import { readThreadSummary } from './wire-parse.js';

interface Vector {
  readonly name: string;
  readonly row: unknown;
}

interface Vectors {
  readonly description: string;
  readonly valid: readonly Vector[];
  readonly invalid: readonly Vector[];
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL('../thread-summary-vectors.json', import.meta.url), 'utf8'),
);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('thread-summary-vectors.json', () => {
  it('有說明，每一筆都有名字、名字不重複', () => {
    expect(vectors.description.length).toBeGreaterThan(0);
    const names = [...vectors.valid, ...vectors.invalid].map((vector) => vector.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(vectors.valid.map((vector) => [vector.name, vector.row] as const))(
    'valid「%s」照嚴格宣告整顆收',
    (_name, row) => {
      expect(ThreadSummarySchema.parse(row)).toEqual(row);
    },
  );

  it.each(vectors.invalid.map((vector) => [vector.name, vector.row] as const))(
    'invalid「%s」整顆不收',
    (_name, row) => {
      expect(ThreadSummarySchema.safeParse(row).success).toBe(false);
    },
  );

  it('宣告的每一格都至少在一筆 valid 裡出現', () => {
    const seen = new Set(vectors.valid.flatMap((vector) => Object.keys(vector.row as object)));
    const declared = Object.keys(ThreadSummarySchema.unwrap().shape);
    expect(declared.filter((key) => !seen.has(key))).toEqual([]);
  });
});

describe('readThreadSummary', () => {
  it('對的一列照收；多的欄位剝掉並記警告；形狀不對回 undefined 並記警告', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const full = vectors.valid[1]!.row;
    expect(readThreadSummary(full, '第 0 列')).toEqual(full);
    expect(warn).not.toHaveBeenCalled();

    const extra = { ...(full as object), origin: 'cli' };
    expect(readThreadSummary(extra, '第 1 列')).toEqual(full);
    expect(warn).toHaveBeenCalledTimes(1);

    expect(readThreadSummary({ threadId: 't', createdAt: 'x' }, '第 2 列')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('寬鬆那份也擋型別錯的選填欄位（不是剝掉了事）', () => {
    expect(
      LOOSE_THREAD_SUMMARY_SCHEMA.safeParse({
        threadId: 't',
        updatedAt: 1,
        running: false,
        blank: false,
        cwd: 7,
      }).success,
    ).toBe(false);
  });
});
