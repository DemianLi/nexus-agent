import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  ThreadEventsPageSchema,
  readThreadEventsPage,
  threadEventsPath,
  threadLogFileName,
  threadLogPath,
} from './thread-events.js';

interface Vector {
  readonly name: string;
  readonly result: unknown;
}

const vectors: { readonly valid: readonly Vector[]; readonly invalid: readonly Vector[] } =
  JSON.parse(readFileSync(new URL('../thread-events-vectors.json', import.meta.url), 'utf8'));

describe('thread-events-vectors.json', () => {
  it.each(vectors.valid.map((vector) => [vector.name, vector] as const))(
    '收：%s',
    (_name, vector) => {
      expect(ThreadEventsPageSchema.parse(vector.result)).toEqual(vector.result);
    },
  );

  it.each(vectors.invalid.map((vector) => [vector.name, vector] as const))(
    '不收：%s',
    (_name, vector) => {
      expect(ThreadEventsPageSchema.safeParse(vector.result).success).toBe(false);
    },
  );
});

describe('readThreadEventsPage', () => {
  it('嚴格的原樣收下，data 不動', () => {
    const page = {
      events: [{ type: 'tool/result', seq: 2, time: 3, data: { nested: { a: [1] } } }],
      next: null,
    };
    expect(readThreadEventsPage(page)).toEqual(page);
  });

  it('信封多了欄位用寬鬆那份收，剝掉多的欄位、data 仍原樣', () => {
    const page = {
      events: [{ type: 'tool/result', seq: 2, time: 3, data: { keep: 1 }, extra: true }],
      next: 3,
      future: 'x',
    };
    expect(readThreadEventsPage(page)).toEqual({
      events: [{ type: 'tool/result', seq: 2, time: 3, data: { keep: 1 } }],
      next: 3,
    });
  });

  it('形狀不對就拋', () => {
    expect(() => readThreadEventsPage({ events: 'nope', next: null })).toThrow(/不認得/u);
  });
});

describe('路徑與檔名', () => {
  it('thread id 編碼進路徑', () => {
    expect(threadEventsPath('a/b')).toBe('/threads/a%2Fb/events');
    expect(threadLogPath('t-1')).toBe('/threads/t-1/log');
  });

  it('下載檔名是 thread id 加主機上的檔名', () => {
    expect(threadLogFileName('t-1', 'session.v3.jsonl')).toBe('t-1.session.v3.jsonl');
  });
});
