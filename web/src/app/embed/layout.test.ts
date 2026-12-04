import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  DENSITIES,
  invalidSizeTokens,
  parseChoice,
  parseHide,
  REASONING_DISPLAYS,
  SIZE_TOKENS,
} from './layout';

afterEach(() => {
  vi.restoreAllMocks();
});

const warnings = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

describe('版面屬性（#3568）', () => {
  test.each([
    ['density', DENSITIES, 'compact', 'comfortable'],
    ['reasoning', REASONING_DISPLAYS, 'indicator', 'full'],
  ] as const)(
    '%s：合法值生效，沒寫是預設，錯值退回預設並講一聲',
    (name, choices, set, fallback) => {
      const warn = warnings();
      expect(parseChoice(name, choices, set)).toBe(set);
      expect(parseChoice(name, choices, null)).toBe(fallback);
      expect(warn).not.toHaveBeenCalled();
      expect(parseChoice(name, choices, 'tiny')).toBe(fallback);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain(`${name} 要是`);
    },
  );

  test('hide：空白分隔，認得的藏、認不得的各講一聲', () => {
    const warn = warnings();
    expect([...parseHide(' new-thread  context\nfeedback ')]).toEqual([
      'new-thread',
      'context',
      'feedback',
    ]);
    expect(parseHide(null).size).toBe(0);
    expect(parseHide('').size).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    expect([...parseHide('approval context')]).toEqual(['context']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('approval');
  });
});

describe('尺寸 token（#3568）', () => {
  /** 假的 `CSS.supports`：只認 `12px` 這種長度（放在 `max()` 裡也算）。真瀏覽器認什麼由 e2e 量。 */
  const supports = (_property: string, value: string) =>
    /^(?:max\()?\d+(?:\.\d+)?(?:px|cqb|%)(?:, 1px\))?$/u.test(value);
  const read = (values: Readonly<Record<string, string>>) => (property: string) =>
    values[property] ?? '';

  test.each(SIZE_TOKENS.map(({ property }) => [property]))(
    '%s：合法值收、錯值回報、沒寫不算',
    (property) => {
      expect(invalidSizeTokens(read({ [property]: ' 12px ' }), supports)).toEqual([]);
      expect(invalidSizeTokens(read({}), supports)).toEqual([]);
      expect(invalidSizeTokens(read({ [property]: 'wide' }), supports)).toEqual([
        [property, 'wide'],
      ]);
    },
  );

  test('全域關鍵字不收；核准卡上限不收百分比', () => {
    expect(invalidSizeTokens(read({ '--nexus-gutter': 'inherit' }), () => true)).toHaveLength(1);
    expect(
      invalidSizeTokens(read({ '--nexus-approval-max-height': '50%' }), () => true),
    ).toHaveLength(1);
  });
});
