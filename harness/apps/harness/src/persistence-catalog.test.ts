/**
 * 目錄排版對照手寫的小型別圖與手寫的期望輸出。對真的 repo 的兩格在 `persistence-schema.test.ts`。
 */

import { describe, expect, it } from 'vitest';
import { renderPersistenceCatalog } from './persistence-catalog.js';
import type { PersistenceSchemaSnapshot, SchemaNode } from './persistence-schema-model.js';

/** 7 種節點各至少一個，加上索引簽名、必填與選填。 */
const NODES: readonly SchemaNode[] = [
  {
    kind: 'object',
    properties: [
      { name: 'id', type: 1, optional: false },
      { name: 'size', type: 2, optional: true },
      { name: 'mode', type: 3, optional: false },
      { name: 'raw', type: 6, optional: false },
      { name: 'extra', type: 7, optional: true },
      { name: 'list', type: 8, optional: false },
      { name: 'pair', type: 9, optional: false },
      { name: 'map', type: 10, optional: false },
      { name: 'variant', type: 11, optional: false },
      { name: 'x-y', type: 13, optional: false },
    ],
    indices: [],
  },
  { kind: 'primitive', type: 'string' },
  { kind: 'primitive', type: 'number' },
  { kind: 'union', types: [4, 5] },
  { kind: 'literal', value: 'a|b' },
  { kind: 'literal', value: true },
  { kind: 'opaque', reason: 'any' },
  { kind: 'opaque', reason: 'unknown' },
  { kind: 'array', element: 3 },
  {
    kind: 'tuple',
    elements: [
      { type: 1, optional: false, rest: false },
      { type: 2, optional: true, rest: false },
      { type: 1, optional: false, rest: true },
    ],
  },
  { kind: 'object', properties: [], indices: [{ key: 1, value: 2 }] },
  { kind: 'union', types: [12, 13] },
  { kind: 'object', properties: [{ name: 'next', type: 11, optional: true }], indices: [] },
  { kind: 'object', properties: [], indices: [] },
];

const EXPECTED = `{
  id: string
  size?: number
  mode: "a|b" | true
  raw: 不透明<any>
  extra?: 不透明<unknown>
  list: ("a|b" | true)[]
  pair: [string, number?, ...string[]]
  map: {
    [key: string]: number
  }
  variant: #11=
    | {
      next?: →#11
    }
    | {}
  "x-y": {}
}`;

function snapshot(nodes: readonly SchemaNode[]): PersistenceSchemaSnapshot {
  return {
    formatVersion: 1,
    roots: [{ key: 'event:t/x', kind: 'event', digest: 'd1', schema: { root: 0, nodes } }],
    types: [
      {
        digest: 'd2',
        names: ['a/one.ts#One', 'b/two.ts#Two'],
        sources: ['a/one.ts', 'b/two.ts'],
      },
      { digest: 'd3', names: [], sources: ['a/one.ts'] },
    ],
  };
}

function block(nodes: readonly SchemaNode[]): string {
  return /```text\n([\s\S]*?)\n```/u.exec(renderPersistenceCatalog(snapshot(nodes)))![1]!;
}

describe('持久化型別目錄', () => {
  it('7 種節點、索引簽名、必填與選填照手寫的期望排版', () => {
    expect(block(NODES)).toBe(EXPECTED);
  });

  it('根帶名稱、種類、摘要；具名型別列出全部名稱與宣告檔，沒名字的不列', () => {
    const text = renderPersistenceCatalog(snapshot(NODES));
    expect(text).toContain('### event:t/x\n\n- 種類：事件\n- 摘要：`d1`\n');
    expect(text.slice(text.indexOf('## 具名型別'))).toBe(
      '## 具名型別\n\n### `One`、`Two`\n\n- 摘要：`d2`\n- 宣告：`a/one.ts`、`b/two.ts`\n',
    );
  });

  it('tuple 的選填與 rest 位置放聯集要加括號，必填位置不加', () => {
    expect(
      block([
        {
          kind: 'tuple',
          elements: [
            { type: 1, optional: false, rest: false },
            { type: 1, optional: true, rest: false },
            { type: 1, optional: false, rest: true },
          ],
        },
        { kind: 'union', types: [2, 3] },
        { kind: 'literal', value: 1 },
        { kind: 'literal', value: 2 },
      ]),
    ).toBe('[1 | 2, (1 | 2)?, ...(1 | 2)[]]');
  });

  it('陣列裡回指祖先聯集的參照不加括號', () => {
    expect(
      block([
        { kind: 'union', types: [1, 2] },
        { kind: 'primitive', type: 'string' },
        { kind: 'array', element: 0 },
      ]),
    ).toBe('#0=string | →#0[]');
  });

  it('換行的聯集另起一行，冒號後不留行尾空白', () => {
    expect(
      block([
        { kind: 'object', properties: [{ name: 'v', type: 1, optional: false }], indices: [] },
        { kind: 'union', types: [2, 3] },
        { kind: 'object', properties: [{ name: 'a', type: 3, optional: false }], indices: [] },
        { kind: 'primitive', type: 'string' },
      ]),
    ).toBe('{\n  v:\n    | {\n      a: string\n    }\n    | string\n}');
  });

  it('指到不存在的節點就拋', () => {
    expect(() => block([{ kind: 'array', element: 9 }])).toThrow('missing node 9');
  });

  const root = NODES[0] as Extract<SchemaNode, { kind: 'object' }>;
  it.each(root.properties.map((property, position) => ({ name: property.name, position })))(
    '欄位 $name 改名、改型別、必填與選填對調，輸出都會變',
    ({ position }) => {
      const original = block(NODES);
      const changed = (change: object): string =>
        block([
          {
            ...root,
            properties: root.properties.map((property, index) =>
              index === position ? { ...property, ...change } : property,
            ),
          },
          ...NODES.slice(1),
        ]);
      const property = root.properties[position]!;
      expect(changed({ name: `${property.name}2` })).not.toBe(original);
      expect(changed({ type: property.type === 2 ? 1 : 2 })).not.toBe(original);
      expect(changed({ optional: !property.optional })).not.toBe(original);
    },
  );
});
