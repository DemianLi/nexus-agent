import { describe, expect, it } from 'vitest';

import { EXPORT_BACKGROUND, withBackground } from '@/features/figure/export';

describe('withBackground：離開對話的 SVG 補白底', () => {
  it('在 title 之後插一塊鋪滿的白色矩形，其餘不動', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>圖</title><g/></svg>';
    const out = withBackground(svg);
    expect(out).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>圖</title><rect x="0" y="0" width="100%" height="100%" fill="${EXPORT_BACKGROUND}"/><g/></svg>`,
    );
  });

  it('沒有 title 也行', () => {
    expect(withBackground('<svg viewBox="0 0 1 1"><g/></svg>')).toContain(
      '<svg viewBox="0 0 1 1"><rect',
    );
  });
});
