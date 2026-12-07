import { describe, expect, it } from 'vitest';

import { checkLayout } from './check.js';
import { DIAGRAM_TYPES, drawDiagram } from './draw.js';
import { REJECTED_SAMPLES, SAMPLES } from './samples.fixture.js';

const ALLOWED_TAGS = new Set([
  'svg',
  'title',
  'rect',
  'text',
  'tspan',
  'line',
  'path',
  'polygon',
  'circle',
  'g',
  'defs',
  'marker',
]);
const ALLOWED_ATTRS = new Set([
  'xmlns',
  'viewBox',
  'width',
  'height',
  'font-family',
  'role',
  'aria-label',
  'x',
  'y',
  'x1',
  'x2',
  'y1',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'dy',
  'd',
  'points',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-linejoin',
  'marker-end',
  'marker-start',
  'font-size',
  'font-weight',
  'text-anchor',
  'id',
  'viewBox',
  'refX',
  'refY',
  'markerWidth',
  'markerHeight',
  'orient',
  'data-role',
  'data-id',
  'data-from',
  'data-to',
  'data-children',
  'data-edge',
]);

/** 只認一份白名單：標籤名與屬性名都在名單內，所以沒有 script、image、href、on* 事件，也沒有外部網址。 */
function expectInert(svg: string): void {
  for (const tag of svg.matchAll(/<\/?([a-zA-Z][\w-]*)([^>]*)>/g)) {
    expect(ALLOWED_TAGS.has(tag[1]!), `標籤 ${tag[1]}`).toBe(true);
    for (const attr of tag[2]!.matchAll(/\s([\w:-]+)="/g))
      expect(ALLOWED_ATTRS.has(attr[1]!), `屬性 ${attr[1]}`).toBe(true);
  }
  for (const attr of svg.matchAll(/\s(fill|stroke|marker-end|marker-start)="([^"]*)"/g)) {
    expect(attr[2], `${attr[1]} 的值只能是色碼、none 或指到文件內的 url(#id)`).toMatch(
      /^(#[0-9A-Fa-f]{3,8}|none|url\(#[\w-]+\))$/,
    );
  }
}

function draw(index: number): string {
  const sample = SAMPLES[index]!;
  const result = drawDiagram(sample.type, sample.title, sample.data);
  if (!result.ok) throw new Error(`${sample.name}：${result.message}`);
  return result.svg;
}

describe('每一類都有樣本', () => {
  it('出廠類型都被樣本涵蓋', () => {
    for (const type of DIAGRAM_TYPES)
      expect(
        SAMPLES.some((s) => s.type === type),
        type,
      ).toBe(true);
  });
});

describe.each(SAMPLES.map((s, index) => [s.name, index] as const))('%s', (_name, index) => {
  it('版面檢查通過（字不超框、線不穿字、字不太小、文字不互壓）', () => {
    expect(checkLayout(draw(index))).toEqual([]);
  });

  it('同一份輸入畫兩次，位元組相同', () => {
    expect(draw(index)).toBe(draw(index));
  });

  it('不載外部資源、不含可執行的東西', () => {
    expectInert(draw(index));
  });
});

describe('標籤裡夾帶腳本或外部資源', () => {
  const evil = '<script>alert(1)</script><img src="http://evil.test/x.png" onerror="x()">"&\'';
  it.each([
    [
      'flow',
      {
        nodes: [
          { id: 'a', label: evil },
          { id: 'b', label: 'B' },
        ],
        edges: [{ from: 'a', to: 'b', label: evil }],
      },
    ],
    ['tree', { label: evil, children: [{ label: evil }] }],
    ['bar', { labels: [evil], series: [{ name: evil, values: [1] }], unit: evil }],
    ['line', { labels: [evil, 'b'], series: [{ name: evil, values: [1, 2] }], unit: evil }],
    ['pie', { items: [{ label: evil, value: 1 }], unit: evil }],
    ['timeline', { events: [{ date: evil, label: evil, note: evil }] }],
    ['sequence', { actors: [evil, 'b'], messages: [{ from: evil, to: 'b', text: evil }] }],
    ['gantt', { tasks: [{ name: evil, start: '2026-01-01', end: '2026-01-02' }] }],
  ] as const)('%s：全部被跳脫成文字', (type, data) => {
    const result = drawDiagram(type, evil, data);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expectInert(result.svg);
    expect(result.svg).toContain('&lt;script&gt;');
  });
});

describe('資料不對時的拒絕', () => {
  it('帶這一類期望的形狀', () => {
    const result = drawDiagram('pie', 't', { items: [{ label: 'a', value: -1 }] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('"items"');
  });

  it('series 長度與 labels 不一致', () => {
    const result = drawDiagram('line', 't', {
      labels: ['a'],
      series: [{ name: 'x', values: [1, 2] }],
    });
    expect(result.ok).toBe(false);
  });

  it('flow 指到不存在的節點', () => {
    const result = drawDiagram('flow', 't', {
      nodes: [{ id: 'a', label: 'A' }],
      edges: [{ from: 'a', to: 'zzz' }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('zzz');
  });

  it('太大的圖不畫', () => {
    const nodes = Array.from({ length: 60 }, (_, i) => ({
      id: `n${i}`,
      label: '很長的標籤'.repeat(8),
    }));
    const edges = nodes
      .slice(1)
      .map((n, i) => ({ from: `n${i}`, to: n.id, label: '長長的線上標籤'.repeat(3) }));
    const result = drawDiagram('flow', 't', { nodes, edges });
    expect(result.ok ? result.svg.length : 0).toBeLessThan(262_144);
  });
});

describe.each(REJECTED_SAMPLES)('畫不出來的輸入要拒收並講原因：$name', (sample) => {
  it('回 ok:false，原因進訊息，不產出圖', () => {
    const result = drawDiagram(sample.type, '拒收', sample.data);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(sample.reason);
  });
});

describe('圖是透明底：不畫紙色底矩形（下載時才補白底）', () => {
  it.each(SAMPLES.map((s) => [s.name, s] as const))('%s', (_name, sample) => {
    const result = drawDiagram(sample.type, sample.title, sample.data);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.svg).not.toContain('data-role="background"');
  });
});
