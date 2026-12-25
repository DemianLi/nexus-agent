/**
 * 版面檢查：只讀**輸出的 SVG**，不讀排版的中間值，也不共用 `text.ts` 的寬度估算。
 *
 * 查這幾件事：字太小、文字超出所屬的框（或畫布）、線條穿過文字、文字互相壓住、標籤離自己的邊太遠、邊的端點沒接在自己節點的框上。
 * 這裡的寬度估算是另一份、偏保守的獨立寫法：CJK 一個字寬、其餘 0.58 個字寬。
 */

export interface LayoutViolation {
  readonly rule:
    | 'font-too-small'
    | 'text-outside-box'
    | 'text-outside-canvas'
    | 'line-through-text'
    | 'text-overlap'
    | 'label-far-from-edge'
    | 'edge-off-node';
  readonly detail: string;
}

interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

interface TextBox extends Box {
  readonly content: string;
  readonly size: number;
  readonly edge?: number;
}

const MIN_FONT = 11;
/** 邊的端點離節點畫出來的框線（圓角、膠囊的弧線、菱形的斜邊）多遠以內算「接在框上」（座標有四捨五入）。 */
const FRAME_TOLERANCE = 1.5;
/** 邊標籤的框離自己那條邊最遠能多遠（px）；超過讀圖的人就看不出它在說哪條線。 */
const MAX_LABEL_DISTANCE = 56;
const WIDE = /[ᄀ-ᇿ⺀-鿿가-퟿豈-﫿＀-￯]/;

function estimate(line: string, size: number): number {
  let em = 0;
  for (const char of line) em += WIDE.test(char) ? 1 : 0.58;
  return em * size;
}

function attr(source: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(source);
  return match === null ? undefined : match[1];
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseTexts(svg: string): TextBox[] {
  const out: TextBox[] = [];
  for (const match of svg.matchAll(/<text\b([^>]*)>(.*?)<\/text>/gs)) {
    const attrs = match[1]!;
    const size = Number(attr(attrs, 'font-size') ?? '16');
    const x = Number(attr(attrs, 'x'));
    const y = Number(attr(attrs, 'y'));
    const anchor = attr(attrs, 'text-anchor') ?? 'start';
    const lines: { text: string; y: number }[] = [];
    let currentY = y;
    for (const span of match[2]!.matchAll(/<tspan\b([^>]*)>(.*?)<\/tspan>/gs)) {
      currentY += Number(attr(span[1]!, 'dy') ?? '0');
      lines.push({ text: unescapeXml(span[2]!), y: currentY });
    }
    let x0 = Infinity;
    let x1 = -Infinity;
    for (const line of lines) {
      const w = estimate(line.text, size);
      const left = anchor === 'middle' ? x - w / 2 : anchor === 'end' ? x - w : x;
      x0 = Math.min(x0, left);
      x1 = Math.max(x1, left + w);
    }
    if (lines.length === 0) continue;
    const edgeAttr =
      attr(attrs, 'data-role') === 'edge-label' ? attr(attrs, 'data-edge') : undefined;
    out.push({
      ...(edgeAttr === undefined ? {} : { edge: Number(edgeAttr) }),
      x0,
      x1,
      y0: y - size * 0.85,
      y1: lines[lines.length - 1]!.y + size * 0.25,
      size,
      content: lines.map((l) => l.text).join(' / '),
    });
  }
  return out;
}

function parseShapeBox(source: string): Box | undefined {
  const rect = /<rect\b([^>]*)\/>/.exec(source);
  if (rect !== null) {
    const x = Number(attr(rect[1]!, 'x'));
    const y = Number(attr(rect[1]!, 'y'));
    return {
      x0: x,
      y0: y,
      x1: x + Number(attr(rect[1]!, 'width')),
      y1: y + Number(attr(rect[1]!, 'height')),
    };
  }
  const polygon = /<polygon\b([^>]*)\/>/.exec(source);
  if (polygon !== null) {
    const pts = (attr(polygon[1]!, 'points') ?? '')
      .split(' ')
      .map((p) => p.split(',').map(Number) as [number, number]);
    return {
      x0: Math.min(...pts.map((p) => p[0])),
      y0: Math.min(...pts.map((p) => p[1])),
      x1: Math.max(...pts.map((p) => p[0])),
      y1: Math.max(...pts.map((p) => p[1])),
    };
  }
  return undefined;
}

type Segment = readonly [number, number, number, number];

function parseSegments(svg: string): { segs: Segment[]; role: string; edge?: number }[] {
  const out: { segs: Segment[]; role: string; edge?: number }[] = [];
  for (const match of svg.matchAll(/<line\b([^>]*)\/>/g)) {
    const role = attr(match[1]!, 'data-role') ?? 'line';
    if (role === 'grid') continue;
    out.push({
      role,
      segs: [
        [
          Number(attr(match[1]!, 'x1')),
          Number(attr(match[1]!, 'y1')),
          Number(attr(match[1]!, 'x2')),
          Number(attr(match[1]!, 'y2')),
        ],
      ],
    });
  }
  for (const match of svg.matchAll(/<path\b([^>]*)\/>/g)) {
    const role = attr(match[1]!, 'data-role');
    if (role !== 'edge' && role !== 'series') continue;
    const d = attr(match[1]!, 'd') ?? '';
    const segs: Segment[] = [];
    let prev: [number, number] | undefined;
    for (const command of d.matchAll(/([ML])([-\d.]+) ([-\d.]+)/g)) {
      const point: [number, number] = [Number(command[2]), Number(command[3])];
      if (command[1] === 'L' && prev !== undefined)
        segs.push([prev[0], prev[1], point[0], point[1]]);
      prev = point;
    }
    const edge = attr(match[1]!, 'data-edge');
    out.push({ role, segs, ...(edge === undefined ? {} : { edge: Number(edge) }) });
  }
  return out;
}

function segmentHitsBox(seg: Segment, box: Box): boolean {
  const [x0, y0, x1, y1] = seg;
  const lo = { x: Math.min(x0, x1), y: Math.min(y0, y1) };
  const hi = { x: Math.max(x0, x1), y: Math.max(y0, y1) };
  if (hi.x < box.x0 || lo.x > box.x1 || hi.y < box.y0 || lo.y > box.y1) return false;
  if (x0 === x1 || y0 === y1) return true;
  const steps = 32;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = x0 + (x1 - x0) * t;
    const y = y0 + (y1 - y0) * t;
    if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1) return true;
  }
  return false;
}

function distanceToSegment(seg: Segment, box: Box): number {
  const [x0, y0, x1, y1] = seg;
  let best = Infinity;
  const steps = 48;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = x0 + (x1 - x0) * t;
    const y = y0 + (y1 - y0) * t;
    const dx = Math.max(box.x0 - x, 0, x - box.x1);
    const dy = Math.max(box.y0 - y, 0, y - box.y1);
    best = Math.min(best, Math.hypot(dx, dy));
  }
  return best;
}

type Point = readonly [number, number];

/** 每個圓角弧切成幾段直線。 */
const CORNER_STEPS = 32;

/**
 * 節點畫出來的外框，取成一圈頂點：多邊形照 `points`；圓角矩形的 rx、ry 只給一個時另一個同值，
 * 再分別夾到寬、高的一半（照 SVG），兩者不同就是橢圓角。
 */
function outlinePoints(source: string): Point[] | undefined {
  const rect = /<rect\b([^>]*)\/>/.exec(source);
  if (rect !== null) {
    const rxAttr = attr(rect[1]!, 'rx');
    const ryAttr = attr(rect[1]!, 'ry');
    const left = Number(attr(rect[1]!, 'x'));
    const top = Number(attr(rect[1]!, 'y'));
    const w = Number(attr(rect[1]!, 'width'));
    const h = Number(attr(rect[1]!, 'height'));
    const rx = Math.min(Number(rxAttr ?? ryAttr ?? 0), w / 2);
    const ry = Math.min(Number(ryAttr ?? rxAttr ?? 0), h / 2);
    // 依序是右下、左下、左上、右上角的圓心，各走四分之一圈。
    const centres: readonly Point[] = [
      [left + w - rx, top + h - ry],
      [left + rx, top + h - ry],
      [left + rx, top + ry],
      [left + w - rx, top + ry],
    ];
    return centres.flatMap(([cx, cy], corner) =>
      Array.from({ length: CORNER_STEPS + 1 }, (_, step): Point => {
        const angle = ((corner + step / CORNER_STEPS) * Math.PI) / 2;
        return [cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)];
      }),
    );
  }
  const polygon = /<polygon\b([^>]*)\/>/.exec(source);
  if (polygon !== null) {
    return (attr(polygon[1]!, 'points') ?? '')
      .split(' ')
      .map((p) => p.split(',').map(Number) as [number, number]);
  }
  return undefined;
}

/** 點到外框（頂點首尾相接）的距離。 */
function outlineDistance(outline: readonly Point[], [x, y]: Point): number {
  let best = Infinity;
  outline.forEach((p, i) => {
    const q = outline[(i + 1) % outline.length]!;
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    const t = Math.max(
      0,
      Math.min(1, ((x - p[0]) * dx + (y - p[1]) * dy) / (dx * dx + dy * dy || 1)),
    );
    best = Math.min(best, Math.hypot(x - (p[0] + dx * t), y - (p[1] + dy * t)));
  });
  return best;
}

function subpaths(d: string): (readonly [number, number])[][] {
  return d
    .split(/(?=M)/)
    .filter((part) => part.trim() !== '')
    .map((part) =>
      [...part.matchAll(/[ML]([-\d.]+) ([-\d.]+)/g)].map(
        (m) => [Number(m[1]), Number(m[2])] as const,
      ),
    );
}

/**
 * 邊的端點要接在自己節點的框上：流程圖的邊用 `data-from`／`data-to`（節點 id），
 * 起點在 from 的框上、終點在 to 的框上；樹狀圖一條路徑是一個父節點到全部子節點（`data-from` 是父節點的編號，
 * `data-children` 是子節點編號，依序），路徑依序是「父節點下的短線、橫向匯流線、各子節點上方的短線」。
 */
function checkEdgeEnds(svg: string): LayoutViolation[] {
  const outlines = new Map<string, Point[]>();
  for (const group of svg.matchAll(/<g\b([^>]*data-role="node"[^>]*)>(.*?)<\/g>/gs)) {
    const id = attr(group[1]!, 'data-id');
    const outline = outlinePoints(group[2]!);
    if (id !== undefined && outline !== undefined) outlines.set(unescapeXml(id), outline);
  }
  const out: LayoutViolation[] = [];
  const need = (
    point: readonly [number, number] | undefined,
    id: string | undefined,
    what: string,
  ): void => {
    if (id === undefined) return;
    const outline = outlines.get(unescapeXml(id));
    if (outline === undefined) return;
    if (point === undefined || outlineDistance(outline, point) > FRAME_TOLERANCE) {
      out.push({
        rule: 'edge-off-node',
        detail: `${what}（${point === undefined ? '無' : `${point[0]},${point[1]}`}）沒接在節點「${unescapeXml(id)}」畫出來的框線上`,
      });
    }
  };
  for (const match of svg.matchAll(/<path\b([^>]*)\/>/g)) {
    const attrs = match[1]!;
    if (attr(attrs, 'data-role') !== 'edge') continue;
    const from = attr(attrs, 'data-from');
    if (from === undefined) continue;
    const parts = subpaths(attr(attrs, 'd') ?? '');
    const children = attr(attrs, 'data-children');
    if (children === undefined) {
      const first = parts[0];
      const last = parts[parts.length - 1];
      need(first?.[0], from, '邊的起點');
      need(last?.[last.length - 1], attr(attrs, 'data-to'), '邊的終點');
    } else {
      need(parts[0]?.[0], from, '父節點下的線');
      children.split(',').forEach((child, index) => {
        const stem = parts[index + 2];
        need(stem?.[stem.length - 1], child, '子節點上的線');
      });
    }
  }
  return out;
}

const overlaps = (a: Box, b: Box): boolean =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/** 檢查一張圖的 SVG，回所有違規；空陣列是通過。 */
export function checkLayout(svg: string): LayoutViolation[] {
  const violations: LayoutViolation[] = [];
  const view = /viewBox="0 0 ([-\d.]+) ([-\d.]+)"/.exec(svg);
  const canvas: Box = { x0: 0, y0: 0, x1: Number(view?.[1] ?? 0), y1: Number(view?.[2] ?? 0) };
  const texts = parseTexts(svg);
  for (const t of texts) {
    if (t.size < MIN_FONT)
      violations.push({ rule: 'font-too-small', detail: `「${t.content}」字級 ${t.size}` });
    if (t.x0 < canvas.x0 || t.y0 < canvas.y0 || t.x1 > canvas.x1 || t.y1 > canvas.y1) {
      violations.push({ rule: 'text-outside-canvas', detail: `「${t.content}」超出畫布` });
    }
  }
  for (const group of svg.matchAll(/<g\b[^>]*data-role="node"[^>]*>(.*?)<\/g>/gs)) {
    const shape = parseShapeBox(group[1]!);
    const inner = parseTexts(group[1]!);
    if (shape === undefined) continue;
    for (const t of inner) {
      if (t.x0 < shape.x0 || t.x1 > shape.x1 || t.y0 < shape.y0 || t.y1 > shape.y1) {
        violations.push({ rule: 'text-outside-box', detail: `「${t.content}」超出所屬的框` });
      }
    }
  }
  const lines = parseSegments(svg);
  for (const t of texts) {
    for (const line of lines) {
      if (line.segs.some((seg) => segmentHitsBox(seg, t))) {
        violations.push({ rule: 'line-through-text', detail: `${line.role} 穿過「${t.content}」` });
      }
    }
  }
  for (const t of texts) {
    if (t.edge === undefined) continue;
    const own = lines.find((line) => line.role === 'edge' && line.edge === t.edge);
    if (own === undefined) continue;
    const distance = Math.min(...own.segs.map((seg) => distanceToSegment(seg, t)));
    if (distance > MAX_LABEL_DISTANCE) {
      violations.push({
        rule: 'label-far-from-edge',
        detail: `邊的標籤「${t.content}」離自己的邊 ${Math.round(distance)}px，讀圖的人看不出它說哪一條`,
      });
    }
  }
  violations.push(...checkEdgeEnds(svg));
  for (let i = 0; i < texts.length; i += 1) {
    for (let j = i + 1; j < texts.length; j += 1) {
      if (overlaps(texts[i]!, texts[j]!)) {
        violations.push({
          rule: 'text-overlap',
          detail: `「${texts[i]!.content}」與「${texts[j]!.content}」重疊`,
        });
      }
    }
  }
  return violations;
}
