import { describe, expect, it } from 'vitest';
import { turnEndKindOf } from './index.js';

describe('turnEndKindOf', () => {
  it.each(['aborted', 'max-tokens', 'max-turns', 'interrupted', 'blocked'] as const)(
    '%s 原樣回',
    (kind) => {
      expect(turnEndKindOf({ kind })).toBe(kind);
    },
  );

  it('不認得的 kind、沒有 kind、kind 不是字串都回 undefined', () => {
    expect(turnEndKindOf({ kind: 'future-kind' })).toBeUndefined();
    expect(turnEndKindOf({})).toBeUndefined();
    expect(turnEndKindOf({ kind: 42 })).toBeUndefined();
  });

  it('null 與原始值回 undefined', () => {
    expect(turnEndKindOf(null)).toBeUndefined();
    expect(turnEndKindOf(undefined)).toBeUndefined();
    expect(turnEndKindOf('blocked')).toBeUndefined();
    expect(turnEndKindOf(7)).toBeUndefined();
  });

  it('帶 kind 的陣列不算 reason', () => {
    expect(turnEndKindOf(Object.assign(['x'], { kind: 'blocked' }))).toBeUndefined();
  });
});
