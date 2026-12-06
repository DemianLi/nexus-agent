import { describe, expect, it } from 'vitest';

import {
  displayOf,
  figureFileName,
  figurePlaceholder,
  svgProblem,
  toolFigure,
} from '@/features/figure/figure-view';
import type { ToolEntry } from '@nexus/wire';

const GOOD =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100" role="img" aria-label="t"><title>t</title><rect x="0" y="0" width="200" height="100" fill="#FBFAF7"/><text x="10" y="20" font-size="12" fill="#111">a&lt;b</text></svg>';

describe('圖的顯示判斷', () => {
  it('排版輸出的 SVG 可以顯示，來源是 data URL 且帶尺寸', () => {
    const d = displayOf({ type: 'bar', title: 't', svg: GOOD });
    expect(d).toMatchObject({ kind: 'image', width: 200, height: 100 });
    expect(d.kind === 'image' && d.src.startsWith('data:image/svg+xml')).toBe(true);
  });

  it('排版輸出用來對位的 data-* 屬性（節點、邊的端點、樹的子節點）不擋', () => {
    const svg = GOOD.replace(
      '<rect ',
      '<path d="M1 1 L2 2" data-role="edge" data-from="0" data-children="1,2" data-to="b" data-edge="3"/><rect data-id="0" ',
    );
    expect(svgProblem(svg)).toBeUndefined();
  });

  it.each([
    ['腳本標籤', GOOD.replace('<title>', '<script>alert(1)</script><title>')],
    ['事件屬性', GOOD.replace('<rect ', '<rect onload="x" ')],
    ['外部圖片', GOOD.replace('<rect ', '<image href="http://a/b.png"/><rect ')],
    ['外部上色', GOOD.replace('fill="#FBFAF7"', 'fill="url(http://x/y)"')],
    ['單引號的事件屬性', GOOD.replace('<rect ', "<rect onload='alert(1)' ")],
    ['沒加引號的事件屬性', GOOD.replace('<rect ', '<rect onload=alert(1) ')],
    ['值裡夾 > 再接單引號屬性', GOOD.replace('<rect ', `<rect x=">" onclick='a' `)],
    ['標籤外夾著沒閉合的 <', GOOD.replace('</svg>', '<rect x="1"</svg>')],
    ['不是 svg 開頭', `<?xml version="1.0"?>${GOOD}`],
  ])('%s：整張不顯示並講原因', (_name, svg) => {
    expect(svgProblem(svg)).toBeDefined();
    expect(displayOf({ type: 'bar', title: 't', svg }).kind).toBe('withheld');
  });

  it('過大被擋下的圖講原因', () => {
    expect(displayOf({ type: 'bar', title: 't', withheld: '圖太大' })).toEqual({
      kind: 'withheld',
      reason: '圖太大',
    });
  });

  it('只有成功的呼叫畫成圖', () => {
    const base = {
      kind: 'tool',
      id: 'a',
      name: 'diagram',
      figure: { type: 'bar', title: 't', svg: GOOD },
    };
    expect(toolFigure({ ...base, status: 'done' } as unknown as ToolEntry)).toBeDefined();
    expect(toolFigure({ ...base, status: 'failed' } as unknown as ToolEntry)).toBeUndefined();
    expect(
      toolFigure({ ...base, name: 'read_mcp_resource', status: 'done' } as unknown as ToolEntry),
    ).toBeUndefined();
  });

  it('佔位字與檔名', () => {
    expect(figurePlaceholder('營收')).toBe('〔圖：營收〕');
    expect(figureFileName('a/b:c?', 'png')).toBe('a b c.png');
    expect(figureFileName('///', 'svg')).toBe('圖.svg');
  });
});
