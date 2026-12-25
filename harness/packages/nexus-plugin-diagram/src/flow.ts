import { z } from 'zod';

import { CONTENT_TOP, el, frame, n, text, textHeight, titleWidth } from './svg.js';
import { THEME } from './theme.js';
import { maxLineWidth, wrapText } from './text.js';

export const MAX_FLOW_NODES = 60;
const NODE_MAX_TEXT_WIDTH = 170;
const NODE_GAP = 30;
const DUMMY_WIDTH = 14;
const LANE_STEP = 14;
const STUB = 26;
const PORT_STEP = 28;

export const flowSchema = z.object({
  nodes: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string().min(1),
        shape: z.enum(['box', 'decision', 'terminal']).optional(),
      }),
    )
    .min(1)
    .max(MAX_FLOW_NODES),
  edges: z
    .array(
      z.object({ from: z.string().min(1), to: z.string().min(1), label: z.string().optional() }),
    )
    .max(MAX_FLOW_NODES * 3),
  direction: z.enum(['down', 'right']).optional(),
});

export type FlowData = z.infer<typeof flowSchema>;

export const FLOW_SHAPE =
  '{"nodes":[{"id":"a","label":"開始","shape":"terminal"},{"id":"b","label":"審核","shape":"decision"}],"edges":[{"from":"a","to":"b","label":"送出"}],"direction":"down"}；shape 是 box、decision 或 terminal，可省略；id 不可重複，edges 的 from／to 要是 nodes 的 id';

interface Vertex {
  readonly key: string;
  readonly dummy: boolean;
  readonly lines: readonly string[];
  readonly shape: 'box' | 'decision' | 'terminal';
  readonly w: number;
  readonly h: number;
  layer: number;
  order: number;
  cross: number;
  main: number;
}

interface Link {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly reversed: boolean;
  chain: string[];
}

const LABEL_GAP = 5;
const LABEL_STEP = 6;
const LABEL_PAD = 3;
const LABEL_REACH = [0, 14, 30, 46] as const;
const LABEL_WRAPS = [90, 150, 56, 30] as const;
/** 上面那幾種折法排到最大層距仍放不下時才用：整段排成一行，塞得進平行邊之間。 */
const ONE_LINE_WRAPS = [...LABEL_WRAPS, Number.POSITIVE_INFINITY] as const;

function validate(data: FlowData): string | undefined {
  const ids = new Set<string>();
  for (const node of data.nodes) {
    if (ids.has(node.id)) return `重複的 node id：${node.id}`;
    ids.add(node.id);
  }
  for (const edge of data.edges) {
    if (edge.from === edge.to)
      return `edge 的 from 和 to 不能相同（${edge.from} 連到自己，畫不出來）：要表達重做或重試，請改連到另一個節點，或把說明寫進節點文字`;
    if (!ids.has(edge.from)) return `edge 的 from 不是任何 node 的 id：${edge.from}`;
    if (!ids.has(edge.to)) return `edge 的 to 不是任何 node 的 id：${edge.to}`;
  }
  return undefined;
}

interface PlacedPath {
  readonly link: Link;
  readonly pts: readonly (readonly [number, number])[];
}

interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

const hits = (a: Box, b: Box): boolean => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

/** 決策節點八角形四個角切掉的邊長（px）。 */
const DECISION_BEVEL = 12;
const GAP_EXTRAS = [0, 24, 48, 96, 160, 240] as const;

/** 圓角矩形節點畫出來的圓角半徑；結束節點是短邊的一半（膠囊）。 */
const cornerRadius = (v: Vertex): number =>
  v.shape === 'terminal' ? Math.min(v.w, v.h) / 2 : THEME.radius;

/**
 * 標籤找不到不壓到別的東西的位置時，把層距加大再排一次，直到都放得下或加到上限。
 * 到上限仍有標籤壓在線上，再准標籤排成一行重跑一輪；那一輪放得下才用，否則用第一輪最後的結果。
 */
export function renderFlow(title: string, data: FlowData): string {
  const problem = validate(data);
  if (problem !== undefined) throw new Error(problem);
  let last = { svg: '', crowded: false, onLine: false };
  for (const extra of GAP_EXTRAS) {
    last = layoutFlow(title, data, extra, LABEL_WRAPS);
    if (!last.crowded) break;
  }
  if (!last.onLine) return last.svg;
  for (const extra of GAP_EXTRAS) {
    const attempt = layoutFlow(title, data, extra, ONE_LINE_WRAPS);
    if (!attempt.crowded) return attempt.svg;
  }
  return last.svg;
}

function layoutFlow(
  title: string,
  data: FlowData,
  extra: number,
  wraps: readonly number[],
): { readonly svg: string; readonly crowded: boolean; readonly onLine: boolean } {
  let crowded = false;
  let onLine = false;
  const laneStep = LANE_STEP + extra / 3;
  const horizontal = data.direction === 'right';

  const links: Link[] = [];
  const outgoing = new Map<string, string[]>();
  for (const node of data.nodes) outgoing.set(node.id, []);
  for (const edge of data.edges) outgoing.get(edge.from)!.push(edge.to);

  const state = new Map<string, 0 | 1 | 2>();
  const back = new Set<string>();
  const visit = (id: string): void => {
    state.set(id, 1);
    for (const next of outgoing.get(id)!) {
      const s = state.get(next) ?? 0;
      if (s === 1) back.add(`${id}\u0000${next}`);
      else if (s === 0) visit(next);
    }
    state.set(id, 2);
  };
  for (const node of data.nodes) if ((state.get(node.id) ?? 0) === 0) visit(node.id);

  const edgesForLayering: { from: string; to: string }[] = [];
  for (const edge of data.edges) {
    const reversed = back.has(`${edge.from}\u0000${edge.to}`);
    links.push({
      from: reversed ? edge.to : edge.from,
      to: reversed ? edge.from : edge.to,
      ...(edge.label === undefined ? {} : { label: edge.label }),
      reversed,
      chain: [],
    });
    edgesForLayering.push({
      from: reversed ? edge.to : edge.from,
      to: reversed ? edge.from : edge.to,
    });
  }

  const outCount = new Map<string, number>();
  const inCount = new Map<string, number>();
  const outLabelWidth = new Map<string, number>();
  for (const link of links) {
    outCount.set(link.from, (outCount.get(link.from) ?? 0) + 1);
    inCount.set(link.to, (inCount.get(link.to) ?? 0) + 1);
    const labelWidth =
      link.label === undefined
        ? 0
        : maxLineWidth(wrapText(link.label, THEME.smallSize, 90), THEME.smallSize);
    outLabelWidth.set(link.from, Math.max(outLabelWidth.get(link.from) ?? 0, labelWidth));
  }
  const portStep = (outbound: boolean, key: string): number =>
    outbound && !horizontal ? Math.max(PORT_STEP, (outLabelWidth.get(key) ?? 0) + 16) : PORT_STEP;

  const vertices = new Map<string, Vertex>();
  for (const node of data.nodes) {
    const maxText = horizontal ? 120 : NODE_MAX_TEXT_WIDTH;
    const lines = wrapText(node.label, THEME.labelSize, maxText);
    const shape = node.shape ?? 'box';
    const padX = shape === 'decision' ? THEME.nodePadX + 8 : THEME.nodePadX;
    const portSpan = (count: number, step: number): number =>
      count > 1 ? (count - 1) * step + 28 : 0;
    const outSpan = portSpan(outCount.get(node.id) ?? 0, portStep(true, node.id));
    const inSpan = portSpan(inCount.get(node.id) ?? 0, PORT_STEP);
    const textW = maxLineWidth(lines, THEME.labelSize) + padX * 2;
    const textH = textHeight(lines.length, THEME.labelSize) + THEME.nodePadY * 2;
    const w = Math.max(64, textW, horizontal ? 0 : Math.max(outSpan, inSpan));
    const h = Math.max(36, textH, horizontal ? Math.max(outSpan, inSpan) : 0);
    vertices.set(node.id, {
      key: node.id,
      dummy: false,
      lines,
      shape,
      w,
      h,
      layer: 0,
      order: 0,
      cross: 0,
      main: 0,
    });
  }

  const incoming = new Map<string, string[]>();
  for (const node of data.nodes) incoming.set(node.id, []);
  for (const e of edgesForLayering) incoming.get(e.to)!.push(e.from);
  const layerOf = new Map<string, number>();
  const layerFor = (id: string): number => {
    const known = layerOf.get(id);
    if (known !== undefined) return known;
    layerOf.set(id, 0);
    let best = 0;
    for (const parent of incoming.get(id)!) best = Math.max(best, layerFor(parent) + 1);
    layerOf.set(id, best);
    return best;
  };
  for (const node of data.nodes) vertices.get(node.id)!.layer = layerFor(node.id);

  let dummyCount = 0;
  for (const link of links) {
    const a = vertices.get(link.from)!;
    const b = vertices.get(link.to)!;
    link.chain = [link.from];
    for (let layer = a.layer + 1; layer < b.layer; layer += 1) {
      const key = `\u0000d${dummyCount}`;
      dummyCount += 1;
      vertices.set(key, {
        key,
        dummy: true,
        lines: [],
        shape: 'box',
        w: DUMMY_WIDTH,
        h: 0,
        layer,
        order: 0,
        cross: 0,
        main: 0,
      });
      link.chain.push(key);
    }
    link.chain.push(link.to);
  }

  const layerCount = Math.max(...[...vertices.values()].map((v) => v.layer)) + 1;
  const layers: string[][] = Array.from({ length: layerCount }, () => []);
  for (const v of vertices.values()) layers[v.layer]!.push(v.key);
  const neighbours = new Map<string, { up: string[]; down: string[] }>();
  for (const key of vertices.keys()) neighbours.set(key, { up: [], down: [] });
  for (const link of links) {
    for (let i = 0; i + 1 < link.chain.length; i += 1) {
      neighbours.get(link.chain[i]!)!.down.push(link.chain[i + 1]!);
      neighbours.get(link.chain[i + 1]!)!.up.push(link.chain[i]!);
    }
  }
  const reindex = (): void => {
    for (const layer of layers) layer.forEach((key, index) => (vertices.get(key)!.order = index));
  };
  reindex();
  const sweep = (down: boolean): void => {
    const sequence = down ? layers.slice(1) : layers.slice(0, -1).reverse();
    for (const layer of sequence) {
      const score = new Map<string, number>();
      for (const key of layer) {
        const refs = down ? neighbours.get(key)!.up : neighbours.get(key)!.down;
        const own = vertices.get(key)!.order;
        score.set(
          key,
          refs.length === 0
            ? own
            : refs.reduce((s, r) => s + vertices.get(r)!.order, 0) / refs.length,
        );
      }
      layer.sort(
        (a, b) => score.get(a)! - score.get(b)! || vertices.get(a)!.order - vertices.get(b)!.order,
      );
      reindex();
    }
  };
  for (let round = 0; round < 4; round += 1) {
    sweep(true);
    sweep(false);
  }

  const crossSize = (v: Vertex): number => (horizontal ? v.h : v.w);
  const mainSize = (v: Vertex): number => (horizontal ? v.w : v.h);
  for (const v of vertices.values())
    if (v.dummy && horizontal) (v as { h: number }).h = DUMMY_WIDTH;

  const lanesPerGap: number[] = Array.from({ length: Math.max(0, layerCount - 1) }, () => 0);
  for (const link of links) {
    for (let i = 0; i + 1 < link.chain.length; i += 1) {
      const gap = vertices.get(link.chain[i]!)!.layer;
      lanesPerGap[gap] = (lanesPerGap[gap] ?? 0) + 1;
    }
  }

  const layerMain: number[] = [];
  const layerSize: number[] = [];
  const gapStart: number[] = [];
  const gapSize: number[] = [];
  let cursor = 0;
  for (let layer = 0; layer < layerCount; layer += 1) {
    const size = Math.max(0, ...layers[layer]!.map((key) => mainSize(vertices.get(key)!)));
    layerMain[layer] = cursor;
    layerSize[layer] = size;
    cursor += size;
    if (layer < layerCount - 1) {
      const lanes = lanesPerGap[layer] ?? 0;
      const gap = STUB + 16 + laneStep * lanes + (horizontal ? 24 : 0) + extra;
      gapStart[layer] = cursor;
      gapSize[layer] = gap;
      cursor += gap;
    }
  }
  const mainTotal = cursor;

  for (const layer of layers) {
    let c = 0;
    for (const key of layer) {
      const v = vertices.get(key)!;
      v.cross = c + crossSize(v) / 2;
      c += crossSize(v) + NODE_GAP;
    }
  }
  const relax = (down: boolean): void => {
    const sequence = down ? layers.slice(1) : layers.slice(0, -1).reverse();
    for (const layer of sequence) {
      let minNext = -Infinity;
      for (const key of layer) {
        const v = vertices.get(key)!;
        const refs = down ? neighbours.get(key)!.up : neighbours.get(key)!.down;
        let want = v.cross;
        if (refs.length > 0)
          want = refs.reduce((s, r) => s + vertices.get(r)!.cross, 0) / refs.length;
        const floor = minNext === -Infinity ? -Infinity : minNext + crossSize(v) / 2;
        v.cross = Math.max(want, floor);
        minNext = v.cross + crossSize(v) / 2 + NODE_GAP;
      }
    }
  };
  for (let round = 0; round < 3; round += 1) {
    relax(true);
    relax(false);
  }
  let minCross = Infinity;
  let maxCross = -Infinity;
  for (const v of vertices.values()) {
    minCross = Math.min(minCross, v.cross - crossSize(v) / 2);
    maxCross = Math.max(maxCross, v.cross + crossSize(v) / 2);
  }
  const crossTotal = maxCross - minCross;

  const originX = THEME.margin;
  const originY = CONTENT_TOP;
  const pad = 20;
  const toXY = (main: number, cross: number): readonly [number, number] =>
    horizontal
      ? [originX + pad + main, originY + pad + (cross - minCross)]
      : [originX + pad + (cross - minCross), originY + pad + main];
  for (const v of vertices.values())
    v.main = layerMain[v.layer]! + (layerSize[v.layer]! - mainSize(v)) / 2;

  const width = Math.max(
    (horizontal ? mainTotal : crossTotal) + (originX + pad) * 2,
    titleWidth(title),
  );
  const height = (horizontal ? crossTotal : mainTotal) + originY + pad * 2 + THEME.margin;

  const portsOut = new Map<string, Link[]>();
  const portsIn = new Map<string, Link[]>();
  for (const link of links) {
    (portsOut.get(link.from) ?? portsOut.set(link.from, []).get(link.from)!).push(link);
    (portsIn.get(link.to) ?? portsIn.set(link.to, []).get(link.to)!).push(link);
  }
  const target = (link: Link, index: number): Vertex => vertices.get(link.chain[index]!)!;
  for (const list of portsOut.values())
    list.sort((a, b) => target(a, 1).cross - target(b, 1).cross);
  for (const list of portsIn.values()) {
    list.sort((a, b) => target(a, a.chain.length - 2).cross - target(b, b.chain.length - 2).cross);
  }
  const portCross = (v: Vertex, list: readonly Link[], link: Link, outbound: boolean): number => {
    const index = list.indexOf(link);
    const step = list.length > 1 ? portStep(outbound, v.key) : 0;
    return v.cross + (index - (list.length - 1) / 2) * step;
  };

  const recess = (v: Vertex, offset: number): number => {
    const half = crossSize(v) / 2;
    if (v.shape === 'decision') return Math.max(0, Math.abs(offset) - (half - DECISION_BEVEL));
    const radius = cornerRadius(v);
    const into = Math.abs(offset) - (half - radius);
    return into <= 0 ? 0 : radius - Math.sqrt(Math.max(0, radius * radius - into * into));
  };

  const edgeSvg: string[] = [];
  const labelSvg: string[] = [];
  let labelRight = 0;
  let labelBottom = 0;
  const paths: PlacedPath[] = [];
  const ordered = [...links].sort(
    (a, b) =>
      vertices.get(a.from)!.cross - vertices.get(b.from)!.cross ||
      vertices.get(a.to)!.cross - vertices.get(b.to)!.cross,
  );
  const lanesAt = new Map<number, Link[]>();
  for (const link of ordered) {
    for (let i = 0; i + 1 < link.chain.length; i += 1) {
      const gap = vertices.get(link.chain[i]!)!.layer;
      (lanesAt.get(gap) ?? lanesAt.set(gap, []).get(gap)!).push(link);
    }
  }
  for (const link of ordered) {
    const a = vertices.get(link.from)!;
    const b = vertices.get(link.to)!;
    const startCross = portCross(a, portsOut.get(link.from)!, link, true);
    const endCross = portCross(b, portsIn.get(link.to)!, link, false);
    const pts: (readonly [number, number])[] = [];
    const startMain = a.main + mainSize(a) - recess(a, startCross - a.cross);
    pts.push([startMain, startCross]);
    const laneMain = (gap: number): number => {
      const list = lanesAt.get(gap)!;
      const index = list.indexOf(link);
      return gapStart[gap]! + STUB + index * laneStep;
    };
    let currentCross = startCross;
    for (let i = 0; i + 1 < link.chain.length; i += 1) {
      const gap = vertices.get(link.chain[i]!)!.layer;
      const nextVertex = vertices.get(link.chain[i + 1]!)!;
      const lane = laneMain(gap);
      const nextCross = i + 2 === link.chain.length ? endCross : nextVertex.cross;
      if (pts[pts.length - 1]![0] !== lane) pts.push([lane, currentCross]);
      pts.push([lane, nextCross]);
      currentCross = nextCross;
      if (i + 2 < link.chain.length) {
        const nextGap = nextVertex.layer;
        pts.push([laneMain(nextGap), currentCross]);
      }
    }
    pts.push([b.main + recess(b, endCross - b.cross), endCross]);
    const compact: (readonly [number, number])[] = [];
    for (const p of pts) {
      const last = compact[compact.length - 1];
      if (last !== undefined && last[0] === p[0] && last[1] === p[1]) continue;
      const before = compact[compact.length - 2];
      if (
        last !== undefined &&
        before !== undefined &&
        ((before[0] === last[0] && last[0] === p[0]) || (before[1] === last[1] && last[1] === p[1]))
      )
        compact.pop();
      compact.push(p);
    }
    const d = compact
      .map((p, index) => {
        const [x, y] = toXY(p[0], p[1]);
        return `${index === 0 ? 'M' : 'L'}${n(x)} ${n(y)}`;
      })
      .join(' ');
    edgeSvg.push(
      el('path', {
        d,
        fill: 'none',
        stroke: link.reversed ? THEME.muted : THEME.line,
        'stroke-width': THEME.strokeWidth,
        'stroke-dasharray': link.reversed ? '5 4' : undefined,
        'marker-end': link.reversed ? undefined : 'url(#arrow)',
        'marker-start': link.reversed ? 'url(#arrow)' : undefined,
        'data-role': 'edge',
        'data-edge': paths.length,
        'data-from': a.key,
        'data-to': b.key,
      }),
    );
    paths.push({ link, pts: compact.map((q) => toXY(q[0], q[1])) });
  }

  const nodeSvg: string[] = [];
  const nodeBoxes: Box[] = [];
  for (const node of data.nodes) {
    const v = vertices.get(node.id)!;
    const [px, py] = toXY(v.main, v.cross);
    const left = horizontal ? px : px - v.w / 2;
    const top = horizontal ? py - v.h / 2 : py;
    nodeBoxes.push({ x0: left, y0: top, x1: left + v.w, y1: top + v.h });
    const shapeSvg =
      v.shape === 'decision'
        ? el('polygon', {
            points: [
              [left + DECISION_BEVEL, top],
              [left + v.w - DECISION_BEVEL, top],
              [left + v.w, top + DECISION_BEVEL],
              [left + v.w, top + v.h - DECISION_BEVEL],
              [left + v.w - DECISION_BEVEL, top + v.h],
              [left + DECISION_BEVEL, top + v.h],
              [left, top + v.h - DECISION_BEVEL],
              [left, top + DECISION_BEVEL],
            ]
              .map((p) => `${n(p[0]!)},${n(p[1]!)}`)
              .join(' '),
            fill: THEME.nodeFill,
            stroke: THEME.accent,
            'stroke-width': THEME.strokeWidth,
            'data-role': 'node-shape',
          })
        : el('rect', {
            x: left,
            y: top,
            width: v.w,
            height: v.h,
            rx: cornerRadius(v),
            ry: cornerRadius(v),
            fill: v.shape === 'terminal' ? THEME.ink : THEME.nodeFill,
            stroke: v.shape === 'terminal' ? THEME.ink : THEME.line,
            'stroke-width': THEME.strokeWidth,
            'data-role': 'node-shape',
          });
    const textTop =
      top + (v.h - textHeight(v.lines.length, THEME.labelSize)) / 2 + THEME.labelSize * 1.0;
    nodeSvg.push(
      el(
        'g',
        { 'data-role': 'node', 'data-id': node.id },
        shapeSvg +
          text(v.lines, left + v.w / 2, textTop, {
            size: THEME.labelSize,
            anchor: 'middle',
            fill: v.shape === 'terminal' ? THEME.paper : THEME.ink,
          }),
      ),
    );
  }

  const segments: { readonly link: Link; readonly box: Box }[] = [];
  for (const { link, pts } of paths) {
    for (let i = 0; i + 1 < pts.length; i += 1) {
      const [x0, y0] = pts[i]!;
      const [x1, y1] = pts[i + 1]!;
      segments.push({
        link,
        box: {
          x0: Math.min(x0, x1) - 1,
          y0: Math.min(y0, y1) - 1,
          x1: Math.max(x0, x1) + 1,
          y1: Math.max(y0, y1) + 1,
        },
      });
    }
  }
  const placedLabels: Box[] = [];
  for (const [edgeIndex, { link, pts }] of paths.entries()) {
    if (link.label === undefined || link.label.length === 0) continue;
    const pad = (box: Box): Box => ({
      x0: box.x0 - LABEL_PAD,
      y0: box.y0 - LABEL_PAD,
      x1: box.x1 + LABEL_PAD,
      y1: box.y1 + LABEL_PAD,
    });
    const free = (box: Box): boolean =>
      box.x0 >= THEME.margin / 2 &&
      box.y0 >= originY &&
      !nodeBoxes.some((node) => hits(pad(box), node)) &&
      !segments.some((segment) => hits(pad(box), segment.box)) &&
      !placedLabels.some((other) => hits(pad(box), other));
    const candidatesFor = (lines: readonly string[], reach = 0): Box[] => {
      const gap = LABEL_GAP + reach;
      const w = maxLineWidth(lines, THEME.smallSize);
      const h = textHeight(lines.length, THEME.smallSize);
      const out: Box[] = [];
      for (let i = 0; i + 1 < pts.length; i += 1) {
        const [x0, y0] = pts[i]!;
        const [x1, y1] = pts[i + 1]!;
        if (x0 === x1) {
          const lo = Math.min(y0, y1);
          const hi = Math.max(y0, y1);
          for (let y = lo + 4; y + h <= hi - 4 + LABEL_STEP; y += LABEL_STEP) {
            out.push({ x0: x0 + gap, y0: y, x1: x0 + gap + w, y1: y + h });
            out.push({ x0: x0 - gap - w, y0: y, x1: x0 - gap, y1: y + h });
          }
        } else {
          const lo = Math.min(x0, x1);
          const hi = Math.max(x0, x1);
          for (let x = lo + 4; x + w <= hi - 4 + LABEL_STEP; x += LABEL_STEP) {
            out.push({ x0: x, y0: y0 - gap - h, x1: x + w, y1: y0 - gap });
            out.push({ x0: x, y0: y0 + gap, x1: x + w, y1: y0 + gap + h });
          }
        }
      }
      return out;
    };
    let lines = wrapText(link.label, THEME.smallSize, LABEL_WRAPS[0]);
    let chosen: Box | undefined;
    search: for (const reach of LABEL_REACH) {
      for (const wrap of wraps) {
        const attempt = wrapText(link.label, THEME.smallSize, wrap);
        const found = candidatesFor(attempt, reach).find(free);
        if (found !== undefined) {
          lines = attempt;
          chosen = found;
          break search;
        }
      }
    }
    if (chosen === undefined) {
      crowded = true;
      const onlyNodes = (box: Box): boolean =>
        !nodeBoxes.some((node) => hits(box, node)) && !placedLabels.some((o) => hits(box, o));
      for (const attempt of [onlyNodes, () => true]) {
        for (const reach of LABEL_REACH) {
          chosen = candidatesFor(lines, reach).find(attempt);
          if (chosen !== undefined) break;
        }
        if (chosen !== undefined) break;
      }
    }
    if (chosen === undefined) continue;
    const box = chosen;
    if (segments.some((segment) => hits(box, segment.box))) onLine = true;
    placedLabels.push(chosen);
    labelRight = Math.max(labelRight, chosen.x1);
    labelBottom = Math.max(labelBottom, chosen.y1);
    labelSvg.push(
      text(lines, chosen.x0, chosen.y0 + THEME.smallSize, {
        size: THEME.smallSize,
        fill: THEME.muted,
        edge: edgeIndex,
      }),
    );
  }

  const defs = el(
    'defs',
    {},
    el(
      'marker',
      {
        id: 'arrow',
        viewBox: '0 0 10 10',
        refX: 9,
        refY: 5,
        markerWidth: 8,
        markerHeight: 8,
        orient: 'auto-start-reverse',
      },
      el('path', { d: 'M0 1 L9 5 L0 9 z', fill: THEME.line }),
    ),
  );
  const svg = frame(
    title,
    Math.max(width, labelRight + THEME.margin),
    Math.max(height, labelBottom + THEME.margin),
    defs + edgeSvg.join('') + nodeSvg.join('') + labelSvg.join(''),
  );
  return { svg, crowded, onLine };
}
