import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  collectSessionEventTypes,
  EVENT_CATALOG_ROOTS,
  KNOWN_EVENT_TYPES_REGENERATE,
} from './known-event-types-catalog.js';
import { repositoryRoot } from './repository-root.js';
import { CLOSERS_TABLE_PATH, renderClosersTable } from './session-log-closers-table.js';
import {
  CLOSERS_VECTORS_PATH,
  bodyOf,
  closersOf,
  renderClosersVectors,
  type ClosersVectors,
} from './session-log-closers-vectors.js';

const text = readFileSync(join(repositoryRoot(), CLOSERS_VECTORS_PATH), 'utf8');
const vectors = JSON.parse(text) as ClosersVectors;

describe('和 Rust 補結共用的向量', () => {
  it(`已提交的 JSON 沒過期（過期了跑：${KNOWN_EVENT_TYPES_REGENERATE}）`, () => {
    expect(text).toBe(renderClosersVectors(vectors));
  });

  it(`已提交的展開表沒過期（過期了跑：${KNOWN_EVENT_TYPES_REGENERATE}）`, () => {
    const root = repositoryRoot();
    const { events } = collectSessionEventTypes(root, EVENT_CATALOG_ROOTS);
    expect(readFileSync(join(root, CLOSERS_TABLE_PATH), 'utf8')).toBe(
      renderClosersTable(events.map((event) => event.name)),
    );
  });

  it('展開表裡沒有省略不掉的缺欄位記號', () => {
    const table = JSON.parse(readFileSync(join(repositoryRoot(), CLOSERS_TABLE_PATH), 'utf8')) as {
      cases: { body: string }[];
    };
    expect(table.cases.filter(({ body }) => body.includes('@OMIT'))).toEqual([]);
  });

  it.each(vectors.cases)('$name：補完再算一次是空的', (vector) => {
    const body = bodyOf(vector);
    const accepted = body.subarray(0, body.lastIndexOf('\n') + 1);
    expect(closersOf(Buffer.concat([accepted, Buffer.from(vector.closers)]))).toBe('');
  });
});
