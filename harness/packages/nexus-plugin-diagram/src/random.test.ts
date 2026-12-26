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
        const v = Math.round(next() * 100 - (negative ? 40 : 0));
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

function sequenceData(next: () => number) {
  const actors = Array.from(
    { length: 2 + Math.floor(next() * 5) },
    (_, i) => `${name(next, 4)}${i}`,
  );
  const pick = () => actors[Math.floor(next() * actors.length)]!;
  return {
    actors,
    messages: Array.from({ length: 1 + Math.floor(next() * 12) }, () => {
      const from = pick();
      const to = next() < 0.35 ? from : pick();
      return { from, to, text: name(next, 20) };
    }),
  };
}

function flowData(next: () => number) {
  const count = 2 + Math.floor(next() * 9);
  const ids = Array.from({ length: count }, (_, i) => `n${i}`);
  const shapes = ['terminal', 'decision', undefined, undefined];
  return {
    ...(next() < 0.4 ? { direction: 'right' } : {}),
    nodes: ids.map((id) => {
      const shape = shapes[Math.floor(next() * shapes.length)];
      return { id, label: name(next, 12), ...(shape ? { shape } : {}) };
    }),
    edges: Array.from({ length: count - 1 + Math.floor(next() * 5) }, (_, i) => {
      const from = ids[i < count - 1 ? i : Math.floor(next() * count)]!;
      const to =
        i < count - 1 ? ids[i + 1]! : next() < 0.2 ? from : ids[Math.floor(next() * count)]!;
      return { from, to, ...(next() < 0.6 ? { label: name(next, 14) } : {}) };
    }),
  };
}

function chainData(next: () => number) {
  const count = 2 + Math.floor(next() * 5);
  const ids = Array.from({ length: count }, (_, i) => `n${i}`);
  return {
    ...(next() < 0.3 ? { direction: 'right' } : {}),
    nodes: ids.map((id) => ({ id, label: name(next, 6) })),
    edges: ids.slice(1).map((to, i) => ({ from: ids[i]!, to, label: name(next, 8 + 6) })),
  };
}

function backEdgeData(next: () => number) {
  const count = 3 + Math.floor(next() * 6);
  const ids = Array.from({ length: count }, (_, i) => `n${i}`);
  const forward = ids.slice(1).map((to, i) => ({ from: ids[i]!, to, label: name(next, 14) }));
  const extra = Array.from({ length: 1 + Math.floor(next() * 4) }, () => {
    const a = Math.floor(next() * count);
    const b = Math.floor(next() * count);
    const [from, to] = a === b ? [ids[count - 1]!, ids[0]!] : [ids[a]!, ids[b]!];
    return { from, to, ...(next() < 0.8 ? { label: name(next, 14) } : {}) };
  });
  return {
    ...(next() < 0.3 ? { direction: 'right' } : {}),
    nodes: ids.map((id) => ({
      id,
      label: name(next, 8),
      ...(next() < 0.5 ? { shape: 'decision' } : {}),
    })),
    edges: [...forward, ...extra],
  };
}

function terminalData(next: () => number) {
  const count = 3 + Math.floor(next() * 7);
  const ids = Array.from({ length: count }, (_, i) => `n${i}`);
  const shape = (i: number): { shape?: string } =>
    i === count - 1 || i === 0 || next() < 0.2
      ? { shape: 'terminal' }
      : next() < 0.3
        ? { shape: 'decision' }
        : {};
  const edges: { from: string; to: string; label?: string }[] = ids.slice(1).map((to, i) => ({
    from: ids[i]!,
    to,
    ...(next() < 0.5 ? { label: name(next, 8) } : {}),
  }));
  for (let k = 0; k < 1 + Math.floor(next() * 5); k += 1) {
    const a = Math.floor(next() * (count - 1));
    edges.push({
      from: ids[a]!,
      to: next() < 0.7 ? ids[count - 1]! : ids[Math.floor(next() * count)]!,
      ...(next() < 0.6 ? { label: name(next, 8) } : {}),
    });
  }
  return {
    direction: next() < 0.7 ? 'right' : 'down',
    nodes: ids.map((id, i) => ({ id, label: name(next, 6), ...shape(i) })),
    edges: edges.filter((e) => e.from !== e.to),
  };
}

function parallelData(next: () => number) {
  const count = 2 + Math.floor(next() * 5);
  const ids = Array.from({ length: count }, (_, i) => `n${i}`);
  const edges: { from: string; to: string; label?: string }[] = ids.slice(1).map((to, i) => ({
    from: ids[i]!,
    to,
    label: name(next, 10),
  }));
  for (let k = 0; k < 2 + Math.floor(next() * 3); k += 1) {
    const a = Math.floor(next() * count);
    let b = Math.floor(next() * count);
    if (a === b) b = (a + 1) % count;
    const label = (): { label?: string } => (next() < 0.8 ? { label: name(next, 10) } : {});
    edges.push({ from: ids[a]!, to: ids[b]!, ...label() });
    if (next() < 0.5) edges.push({ from: ids[b]!, to: ids[a]!, ...label() });
  }
  return {
    ...(next() < 0.3 ? { direction: 'right' } : {}),
    nodes: ids.map((id) => ({
      id,
      label: name(next, 6),
      ...(next() < 0.3 ? { shape: 'decision' } : {}),
    })),
    edges,
  };
}

function parallelLongData(next: () => number) {
  const count = 2 + Math.floor(next() * 5);
  const ids = Array.from({ length: count }, (_, i) => `n${i}`);
  const long = (min: number): string => {
    let out = name(next, 6);
    while (out.length < min) out += name(next, 6);
    return out;
  };
  const edges = ids.slice(1).map((to, i) => ({ from: ids[i]!, to, label: long(7) }));
  const a = Math.floor(next() * (count - 1));
  for (let k = 0; k < 2 + Math.floor(next() * 3); k += 1)
    edges.push({ from: ids[a]!, to: ids[a + 1]!, label: long(12) });
  if (next() < 0.7) edges.push({ from: ids[a + 1]!, to: ids[a]!, label: long(7) });
  return {
    direction: 'right',
    nodes: ids.map((id) => ({
      id,
      label: name(next, 12),
      ...(next() < 0.3 ? { shape: 'decision' } : {}),
    })),
    edges,
  };
}

describe('隨機結構：sequence 與 flow 的角色、訊息、節點、連線都變動', () => {
  it.each([
    ['sequence', sequenceData, 11],
    ['flow', flowData, 13],
    ['flow', chainData, 17],
    ['flow', backEdgeData, 19],
    ['flow', parallelData, 23],
    ['flow', terminalData, 29],
    ['flow', parallelLongData, 31],
  ] as const)('%s：固定種子 300 筆', (type, make, seed) => {
    const next = rng(seed);
    const bad: string[] = [];
    let drawn = 0;
    let rejected = 0;
    for (let i = 0; i < 300; i += 1) {
      const data = make(next);
      const result = drawDiagram(type, `隨機 ${i}`, data);
      const selfLoop =
        type === 'flow' &&
        (data as { edges: { from: string; to: string }[] }).edges.some((e) => e.from === e.to);
      if (selfLoop) {
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toContain('不能相同');
        rejected += 1;
        continue;
      }
      if (!result.ok) continue;
      drawn += 1;
      const problems = checkLayout(result.svg);
      if (problems.length > 0) bad.push(`#${i} ${JSON.stringify(problems[0])}`);
    }
    expect(drawn).toBeGreaterThan(100);
    if (make === flowData) expect(rejected).toBeGreaterThan(0);
    if (bad.length) throw new Error(bad.join(' | '));
    expect(bad).toEqual([]);
  });
});
