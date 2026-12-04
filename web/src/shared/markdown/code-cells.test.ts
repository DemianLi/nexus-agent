import { describe, expect, test } from 'vitest';

import { isShortCodeCell } from './code-cells';

describe('代碼類短值（#3568）', () => {
  test.each(['AHU-07', ' B-07 ', '2026-12-04', 'CH-A-01', 'v1.2-rc'])('%s 是', (text) => {
    expect(isShortCodeCell(text)).toBe(true);
  });

  test.each(['AHU', '-5', '12-', 'AHU-07 停機', '冷卻泵-A', 'a'.repeat(15) + '-123456'])(
    '%s 不是',
    (text) => {
      expect(isShortCodeCell(text)).toBe(false);
    },
  );
});
