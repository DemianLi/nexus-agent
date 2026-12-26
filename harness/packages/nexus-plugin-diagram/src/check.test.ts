import { describe, expect, it } from 'vitest';

import { checkLayout } from './check.js';
import { drawDiagram } from './draw.js';
import { SAMPLES } from './samples.fixture.js';

const svg = (body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">${body}</svg>`;
const text = (x: number, y: number, size: number, content: string, anchor = ''): string =>
  `<text x="${x}" y="${y}" font-size="${size}"${anchor}><tspan x="${x}" dy="0">${content}</tspan></text>`;
const rules = (source: string): string[] => checkLayout(source).map((v) => v.rule);

describe('版面檢查的每一條規則，各有紅例與綠例', () => {
  it('字太小：紅 10px，綠 12px', () => {
    expect(rules(svg(text(10, 50, 10, 'abc')))).toContain('font-too-small');
    expect(rules(svg(text(10, 50, 12, 'abc')))).toEqual([]);
  });

  it('文字超出所屬的框：紅（窄框裝長字），綠（寬框）', () => {
    const node = (w: number) =>
      `<g data-role="node"><rect x="10" y="10" width="${w}" height="30" data-role="node-shape"/>${text(15, 30, 14, '這是一段很長的文字')}</g>`;
    expect(rules(svg(node(40)))).toContain('text-outside-box');
    expect(rules(svg(node(180)))).toEqual([]);
  });

  it('文字超出畫布：紅，綠', () => {
    expect(rules(svg(text(150, 50, 14, '這段字會超出右邊')))).toContain('text-outside-canvas');
    expect(rules(svg(text(10, 50, 14, '好')))).toEqual([]);
  });

  it('線條穿過文字：紅（線穿過字），綠（線在字下方）', () => {
    const line = (y: number) => `<line x1="0" x2="200" y1="${y}" y2="${y}" data-role="axis"/>`;
    expect(rules(svg(text(10, 50, 14, '文字') + line(46)))).toContain('line-through-text');
    expect(rules(svg(text(10, 50, 14, '文字') + line(70)))).toEqual([]);
  });

  it('折線的線段穿過文字：紅', () => {
    const path = `<path d="M0 0 L200 100" data-role="edge"/>`;
    expect(rules(svg(text(95, 54, 14, '字') + path))).toContain('line-through-text');
  });

  it('格線不算穿字', () => {
    const grid = `<line x1="0" x2="200" y1="46" y2="46" data-role="grid"/>`;
    expect(rules(svg(text(10, 50, 14, '文字') + grid))).toEqual([]);
  });

  it('文字互相壓住：紅，綠', () => {
    expect(rules(svg(text(10, 50, 14, '文字甲') + text(20, 52, 14, '文字乙')))).toContain(
      'text-overlap',
    );
    expect(rules(svg(text(10, 30, 14, '文字甲') + text(10, 70, 14, '文字乙')))).toEqual([]);
  });

  it('text-anchor 為 middle 與 end 時，水平範圍照錨點算', () => {
    expect(rules(svg(text(5, 50, 14, '很長的一段字', ' text-anchor="middle"')))).toContain(
      'text-outside-canvas',
    );
    expect(rules(svg(text(195, 50, 14, '很長的一段字', ' text-anchor="end"')))).toEqual([]);
  });

  it('邊的標籤離自己的邊太遠：紅（在畫布另一頭），綠（貼著邊）', () => {
    const edge = `<path d="M20 10 L20 90" data-role="edge" data-edge="0"/>`;
    const label = (x: number): string =>
      `<text x="${x}" y="50" font-size="12" data-role="edge-label" data-edge="0"><tspan x="${x}" dy="0">標籤</tspan></text>`;
    expect(rules(svg(edge + label(150)))).toContain('label-far-from-edge');
    expect(rules(svg(edge + label(26)))).toEqual([]);
  });

  it('邊的端點沒接在自己節點的框上：紅（浮在框外），綠（接在框上）', () => {
    const node = (id: string, y: number): string =>
      `<g data-role="node" data-id="${id}"><rect x="40" y="${y}" width="80" height="20" data-role="node-shape"/></g>`;
    const edge = (y1: number, y2: number): string =>
      `<path d="M80 ${y1} L80 ${y2}" data-role="edge" data-edge="0" data-from="a" data-to="b"/>`;
    const nodes = node('a', 10) + node('b', 70);
    expect(rules(svg(nodes + edge(30, 70)))).toEqual([]);
    expect(rules(svg(nodes + edge(40, 70)))).toContain('edge-off-node');
    expect(rules(svg(nodes + edge(30, 60)))).toContain('edge-off-node');
  });

  it('端點量的是畫出來的框線：膠囊的弧線、菱形的斜邊，離外接矩形的邊還有一段就是紅', () => {
    const pill = `<g data-role="node" data-id="e"><rect x="100" y="10" width="64" height="84" rx="32" ry="32" data-role="node-shape"/></g>`;
    const from = `<g data-role="node" data-id="a"><rect x="10" y="5" width="40" height="90" data-role="node-shape"/></g>`;
    const edge = (x: number, y: number): string =>
      `<path d="M50 ${y} L${x} ${y}" data-role="edge" data-edge="0" data-from="a" data-to="e"/>`;
    expect(rules(svg(from + pill + edge(100, 52)))).toEqual([]);
    expect(rules(svg(from + pill + edge(100, 12)))).toContain('edge-off-node');
    expect(rules(svg(from + pill + edge(100 + 32 - Math.sqrt(32 * 32 - 10 * 10), 32)))).toEqual([]);
    const diamond = `<g data-role="node" data-id="e"><polygon points="112,10 152,10 164,22 164,82 152,94 112,94 100,82 100,22" data-role="node-shape"/></g>`;
    expect(rules(svg(from + diamond + edge(100, 52)))).toEqual([]);
    expect(rules(svg(from + diamond + edge(100, 12)))).toContain('edge-off-node');
    expect(rules(svg(from + diamond + edge(106, 16)))).toEqual([]);
  });

  it.each([
    ['只給 rx，高的框', 64, 200, 'rx="150"', 32, 100],
    ['只給 ry，寬的框', 200, 64, 'ry="150"', 100, 32],
    ['rx、ry 不同', 100, 100, 'rx="20" ry="45"', 20, 45],
  ])('橢圓角：%s，rx、ry 各自夾到寬、高的一半', (_name, w, h, corner, rx, ry) => {
    const shape = `<g data-role="node" data-id="e"><rect x="80" y="0" width="${w}" height="${h}" ${corner} data-role="node-shape"/></g>`;
    const from = `<g data-role="node" data-id="a"><rect x="0" y="0" width="20" height="200" data-role="node-shape"/></g>`;
    const edge = (x: number, y: number): string =>
      `<path d="M20 100 L${x} ${y}" data-role="edge" data-edge="0" data-from="a" data-to="e"/>`;
    /** 左上角弧上 45 度的點；`r` 兩邊同值就是把框量成圓角。 */
    const corner45 = (cx: number, cy: number): [number, number] => [
      80 + cx - cx * Math.SQRT1_2,
      cy - cy * Math.SQRT1_2,
    ];
    const offNode = (point: [number, number]): boolean =>
      rules(svg(from + shape + edge(...point))).includes('edge-off-node');
    expect(offNode(corner45(rx, ry))).toBe(false);
    expect(offNode(corner45(Math.min(rx, ry), Math.min(rx, ry)))).toBe(true);
  });

  it('樹狀圖的邊：父節點下與子節點上的線都要接在框上', () => {
    const node = (id: number, x: number, y: number): string =>
      `<g data-role="node" data-id="${id}"><rect x="${x}" y="${y}" width="40" height="20" data-role="node-shape"/></g>`;
    const nodes = node(0, 80, 5) + node(1, 20, 70) + node(2, 140, 70);
    const edge = (childY: number): string =>
      `<path d="M100 25 L100 45 M40 45 L160 45 M40 45 L40 ${childY} M160 45 L160 70" data-role="edge" data-from="0" data-children="1,2"/>`;
    expect(rules(svg(nodes + edge(70)))).toEqual([]);
    expect(rules(svg(nodes + edge(60)))).toContain('edge-off-node');
  });
});

describe('突變：把邊的端點挪出節點框，檢查要紅', () => {
  for (const type of ['flow', 'tree'] as const) {
    it(`${type}：每個樣本，原圖綠、端點挪出去後紅`, () => {
      const samples = SAMPLES.filter((sample) => sample.type === type);
      expect(samples.length).toBeGreaterThan(0);
      for (const sample of samples) {
        const result = drawDiagram(sample.type, sample.title, sample.data);
        if (!result.ok) throw new Error(`${sample.name} 畫不出來`);
        expect(rules(result.svg), sample.name).not.toContain('edge-off-node');
        const moved = result.svg.replace(
          /(<path d=")M([-\d.]+) ([-\d.]+)([^>]*data-role="edge")/g,
          (_all, head: string, x: string, y: string, tail: string) =>
            `${head}M${Number(x) + 40} ${Number(y) + 40}${tail}`,
        );
        expect(moved, sample.name).not.toBe(result.svg);
        expect(rules(moved), sample.name).toContain('edge-off-node');
      }
    });
  }
});

describe('端點檢查：認不出外框的節點一律算沒接上', () => {
  const frame = '<rect x="100" y="10" width="40" height="40" data-role="node-shape"/>';
  const check = (shape: string): string[] =>
    checkLayout(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">' +
        '<g data-role="node" data-id="a"><rect x="10" y="10" width="40" height="40" data-role="node-shape"/></g>' +
        `<g data-role="node" data-id="b">${shape}</g>` +
        '<path d="M50 30 L100 30" data-role="edge" data-edge="0" data-from="a" data-to="b"/></svg>',
    ).map((v) => v.rule);

  it('矩形外框、終點在框線上：放行', () => {
    expect(check(frame)).toEqual([]);
  });

  it.each([
    ['ellipse', '<ellipse cx="120" cy="30" rx="20" ry="20" data-role="node-shape"/>'],
    ['path', '<path d="M100 10 L140 10 L140 50 Z" data-role="node-shape"/>'],
    ['沒有外框', ''],
  ])('外框是 %s：報 edge-off-node', (_name, shape) => {
    expect(check(shape)).toEqual(['edge-off-node']);
  });
});

describe('流程圖標籤放不下時的第二輪（整段排成一行）', () => {
  const flow = (labels: readonly string[]): string => {
    const result = drawDiagram('flow', '往返', {
      direction: 'right',
      nodes: [
        { id: 'a', label: '十丙' },
        { id: 'b', label: '四構長一度己九甲乙結九' },
      ],
      edges: [
        { from: 'a', to: 'b', label: labels[0] },
        { from: 'b', to: 'a', label: labels[1] },
        { from: 'b', to: 'a', label: labels[2] },
      ],
    });
    if (!result.ok) throw new Error(result.message);
    return result.svg;
  };
  const lineCounts = (source: string): number[] =>
    [...source.matchAll(/data-role="edge-label"[^>]*>(.*?)<\/text>/g)].map(
      (m) => m[1]!.split('<tspan').length - 1,
    );

  it('放不寬鬆但沒壓到線的標籤不動，維持折行', () => {
    expect(lineCounts(flow(['六構五丁期六三處室電長乙力癸官']))[0]).toBeGreaterThan(1);
  });

  it('排成一行也放不下時，沿用折行的版面', () => {
    const long = '經費'.repeat(100);
    expect(lineCounts(flow([long, long, long])).every((count) => count > 1)).toBe(true);
  });
});
