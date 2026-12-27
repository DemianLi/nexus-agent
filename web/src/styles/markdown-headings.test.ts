// @vitest-environment node
import { describe, expect, test } from 'vitest';

import { readCascade } from './css-cascade';

/**
 * markdown 標題的字級看它在訊息裡的級（`data-md-rank`），不看輸出的標籤（`docs/development/web-ui.md` §5「字型」）：
 * 使用處要把標籤層級接在頁面的大綱底下時，換標籤不能連字級一起換掉。
 */

const cascade = readCascade();
const MARKDOWN = 'styles/markdown.css';

const rank = (n: number) => `.markdown [data-md-rank='${n}']`;

describe('markdown 標題的字級看 data-md-rank', () => {
  test('markdown.css 沒有任何宣告掛在 h1–h6 標籤上', () => {
    const byTag = cascade.declarations
      .filter((d) => d.file === MARKDOWN && /(^|[\s>+~(,])h[1-6]\b/.test(d.selector))
      .map((d) => `${d.selector} { ${d.property} }`);
    expect(byTag).toEqual([]);
  });

  test.each([
    [1, '1.375em'],
    [2, '1.2em'],
    [3, '1.075em'],
  ])('第 %i 級的字級是 %s', (n, size) => {
    expect(cascade.value([rank(n)], 'font-size')).toBe(size);
  });

  test.each([4, 5, 6])('第 %i 級不放大（跟內文同大）', (n) => {
    expect(cascade.value([rank(n)], 'font-size')).toBeUndefined();
  });

  test.each([1, 2, 3, 4, 5, 6])('第 %i 級的字重 500、行高 1.35', (n) => {
    expect(cascade.value(['.markdown [data-md-rank]', rank(n)], 'font-weight')).toBe('500');
    expect(cascade.value(['.markdown [data-md-rank]', rank(n)], 'line-height')).toBe('1.35');
  });

  test('不是第一個的標題有上距', () => {
    expect(cascade.value(['.markdown > [data-md-rank]:not(:first-child)'], 'margin-top')).toBe(
      '1.25em',
    );
  });
});
