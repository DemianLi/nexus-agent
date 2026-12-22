import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { KNOWN_EVENT_TYPES_REGENERATE } from './known-event-types-catalog.js';
import { repositoryRoot } from './repository-root.js';
import {
  CLOSERS_VECTORS_PATH,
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

  it.each(vectors.cases)('$name：補完再算一次是空的', ({ body, closers }) => {
    // 撕裂的尾巴續接時先截掉。
    const accepted = body.slice(0, body.lastIndexOf('\n') + 1);
    expect(closersOf(accepted + closers)).toBe('');
  });
});
