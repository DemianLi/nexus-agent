import { describe, expect, it } from 'vitest';

import { checkLayout } from './check.js';
import { drawDiagram } from './draw.js';
import { SAMPLES } from './samples.fixture.js';

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const POOL = '結構電力長官室行政組執行處用度研究期甲乙丙丁戊己庚辛壬癸一二三四五六七八九十';

function name(next: () => number, max: number): string {
  const length = 1 + Math.floor(next() * max);
  let out = '';
  for (let i = 0; i < length; i += 1) out += POOL[Math.floor(next() * POOL.length)];
  return out;
}

function series(next: () => number, type: 'bar' | 'line') {
  const count = 2 + Math.floor(next() * (type === 'bar' ? 12 : 16));
  const k = 1 + Math.floor(next() * 3);
  const negative = next() < 0.5;
  return {
    labels: Array.from({ length: count }, () => name(next, 5)),
    series: Array.from({ length: k }, (_, i) => ({
      name: `S${i + 1}`,
      values: Array.from({ length: count }, () => {
        const v = Math.round(next() * 100 * (negative ? 1 : 1) - (negative ? 40 : 0));
        return type === 'line' && next() < 0.1 ? null : v;
      }),
    })),
    ...(next() < 0.3 ? { unit: '%' } : {}),
  };
}

describe('隨機資料：版面檢查要全綠', () => {
  it.each(['bar', 'line'] as const)('%s：固定種子 300 筆（含負值、長名稱、多類別）', (type) => {
    const next = rng(type === 'bar' ? 20261206 : 7);
    const bad: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      const data = series(next, type);
      const result = drawDiagram(type, `隨機 ${i}`, data);
      if (!result.ok) continue;
      const problems = checkLayout(result.svg);
      if (problems.length > 0) bad.push(`#${i} ${JSON.stringify(problems[0])}`);
    }
    expect(bad).toEqual([]);
  });
});

const TEXT_KEYS = new Set(['label', 'name', 'text', 'task', 'note', 'description']);

function relabel(value: unknown, next: () => number, key = ''): unknown {
  if (typeof value === 'string') return TEXT_KEYS.has(key) ? name(next, 8) : value;
  if (Array.isArray(value)) return value.map((item) => relabel(item, next, key));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, relabel(v, next, k)]));
  }
  return value;
}

describe('其餘類型：樣本的文字換成隨機長短，版面檢查要全綠', () => {
  it.each(SAMPLES.filter((sample) => sample.type !== 'bar' && sample.type !== 'line'))(
    '$name',
    (sample) => {
      const next = rng(99);
      const bad: string[] = [];
      for (let i = 0; i < 60; i += 1) {
        const result = drawDiagram(sample.type, sample.title, relabel(sample.data, next));
        if (!result.ok) continue;
        const problems = checkLayout(result.svg);
        if (problems.length > 0) bad.push(`#${i} ${JSON.stringify(problems[0])}`);
      }
      expect(bad).toEqual([]);
    },
  );
});
