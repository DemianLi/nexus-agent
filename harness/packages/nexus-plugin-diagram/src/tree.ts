import { z } from 'zod';

import { CONTENT_TOP, el, frame, n, text, textHeight, titleWidth } from './svg.js';
import { THEME } from './theme.js';
import { maxLineWidth, wrapText } from './text.js';

export const MAX_TREE_NODES = 80;

interface TreeNodeInput {
  label: string;
  children?: TreeNodeInput[];
}

const treeNodeSchema: z.ZodType<TreeNodeInput> = z.lazy(() =>
  z.object({ label: z.string().min(1), children: z.array(treeNodeSchema).optional() }),
);
export const treeSchema = treeNodeSchema;
export type TreeData = TreeNodeInput;
export const TREE_SHAPE =
  '{"label":"局長","children":[{"label":"科長甲","children":[{"label":"股長"}]},{"label":"科長乙"}]}；用 label 與 children 巢狀，最多 80 個節點';

interface Placed {
  readonly id: number;
  readonly lines: readonly string[];
  readonly w: number;
  readonly h: number;
  readonly children: Placed[];
  depth: number;
  cross: number;
  slot: number;
}

const GAP_CROSS = 22;
const GAP_MAIN = 44;

function build(
  node: TreeNodeInput,
  depth: number,
  horizontal: boolean,
  counter: { count: number },
): Placed {
  counter.count += 1;
  if (counter.count > MAX_TREE_NODES)
    throw new Error(`節點超過 ${MAX_TREE_NODES} 個，請拆成幾張圖`);
  const lines = wrapText(node.label, THEME.labelSize, horizontal ? 160 : 120);
  const w = Math.max(56, maxLineWidth(lines, THEME.labelSize) + THEME.nodePadX * 2);
  const h = Math.max(34, textHeight(lines.length, THEME.labelSize) + THEME.nodePadY * 2);
  return {
    id: counter.count,
    lines,
    w,
    h,
    children: (node.children ?? []).map((child) => build(child, depth + 1, horizontal, counter)),
    depth,
    cross: 0,
    slot: 0,
  };
}

export function renderTree(title: string, data: TreeData): string {
  const probe = build(data, 0, false, { count: 0 });
  const leafWidth = (p: Placed): number =>
    p.children.length === 0 ? p.w + GAP_CROSS : p.children.reduce((s, c) => s + leafWidth(c), 0);
  const horizontal = leafWidth(probe) > 900;
  const root = horizontal ? build(data, 0, true, { count: 0 }) : probe;
  const crossOf = (p: Placed): number => (horizontal ? p.h : p.w);
  const mainOf = (p: Placed): number => (horizontal ? p.w : p.h);
  const measure = (p: Placed): number => {
    const own = crossOf(p) + GAP_CROSS;
    p.slot = Math.max(
      own,
      p.children.reduce((s, c) => s + measure(c), 0),
    );
    return p.slot;
  };
  measure(root);
  const levels: number[] = [];
  const collect = (p: Placed): void => {
    levels[p.depth] = Math.max(levels[p.depth] ?? 0, mainOf(p));
    p.children.forEach(collect);
  };
  collect(root);
  const levelStart: number[] = [];
  let acc = 0;
  levels.forEach((size, i) => {
    levelStart[i] = acc;
    acc += size + GAP_MAIN;
  });
  const mainTotal = acc - GAP_MAIN;
  const crossTotal = root.slot - GAP_CROSS;
  const place = (p: Placed, from: number): void => {
    p.cross = from + p.slot / 2 - GAP_CROSS / 2;
    let c = from;
    for (const child of p.children) {
      place(child, c);
      c += child.slot;
    }
  };
  place(root, 0);

  const pad = THEME.margin;
  const top = CONTENT_TOP;
  const edges: string[] = [];
  const nodes: string[] = [];
  const xy = (main: number, cross: number): readonly [number, number] =>
    horizontal ? [pad + main, top + cross] : [pad + cross, top + main];
  const walk = (p: Placed): void => {
    const mainStart = levelStart[p.depth]! + (levels[p.depth]! - mainOf(p)) / 2;
    const [cx, cy] = xy(mainStart, p.cross);
    const left = horizontal ? cx : cx - p.w / 2;
    const upper = horizontal ? cy - p.h / 2 : cy;
    nodes.push(
      el(
        'g',
        { 'data-role': 'node', 'data-id': p.id },
        el('rect', {
          x: left,
          y: upper,
          width: p.w,
          height: p.h,
          rx: THEME.radius,
          fill: p.depth === 0 ? THEME.ink : THEME.nodeFill,
          stroke: p.depth === 0 ? THEME.ink : THEME.line,
          'stroke-width': THEME.strokeWidth,
          'data-role': 'node-shape',
        }) +
          text(
            p.lines,
            left + p.w / 2,
            upper + (p.h - textHeight(p.lines.length, THEME.labelSize)) / 2 + THEME.labelSize,
            {
              size: THEME.labelSize,
              anchor: 'middle',
              fill: p.depth === 0 ? THEME.paper : THEME.ink,
            },
          ),
      ),
    );
    if (p.children.length > 0) {
      const parentEnd = mainStart + mainOf(p);
      const midMain = levelStart[p.depth + 1]! - GAP_MAIN / 2;
      const [ax, ay] = xy(parentEnd, p.cross);
      const [mx, my] = xy(midMain, p.cross);
      let d = `M${n(ax)} ${n(ay)} L${n(mx)} ${n(my)}`;
      const first = p.children[0]!.cross;
      const last = p.children[p.children.length - 1]!.cross;
      const [bx, by] = xy(midMain, first);
      const [ex, ey] = xy(midMain, last);
      d += ` M${n(bx)} ${n(by)} L${n(ex)} ${n(ey)}`;
      for (const child of p.children) {
        const childStart = levelStart[child.depth]! + (levels[child.depth]! - mainOf(child)) / 2;
        const [sx, sy] = xy(midMain, child.cross);
        const [tx, ty] = xy(childStart, child.cross);
        d += ` M${n(sx)} ${n(sy)} L${n(tx)} ${n(ty)}`;
      }
      edges.push(
        el('path', {
          d,
          fill: 'none',
          stroke: THEME.line,
          'stroke-width': THEME.strokeWidth,
          'data-role': 'edge',
          'data-from': p.id,
          'data-children': p.children.map((child) => child.id).join(','),
        }),
      );
    }
    p.children.forEach(walk);
  };
  walk(root);
  const width = Math.max(titleWidth(title), (horizontal ? mainTotal : crossTotal) + pad * 2);
  const height = (horizontal ? crossTotal : mainTotal) + top + pad;
  return frame(title, width, height, edges.join('') + nodes.join(''));
}
