/**
 * 把排版弄壞，檢查要紅：文字量測整個縮成原來的 4 成，框與位置照縮，實際文字（檢查器自己的保守估算）就超框、互壓。
 * 沒有這條，「檢查器永遠綠」跟「排版真的對」分不出來。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('./text.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./text.js')>();
  return {
    ...actual,
    textWidth: (text: string, size: number) => actual.textWidth(text, size) * 0.4,
    maxLineWidth: (lines: readonly string[], size: number) =>
      actual.maxLineWidth(lines, size) * 0.4,
    wrapText: (text: string, size: number, max: number) => actual.wrapText(text, size, max * 2.5),
  };
});

const { checkLayout } = await import('./check.js');
const { drawDiagram } = await import('./draw.js');
const { SAMPLES } = await import('./samples.fixture.js');

describe('排版弄壞時，每一類至少一個樣本檢查變紅', () => {
  for (const type of [
    'flow',
    'tree',
    'bar',
    'line',
    'pie',
    'timeline',
    'sequence',
    'gantt',
  ] as const) {
    it(type, () => {
      const reds = SAMPLES.filter((s) => s.type === type).map((s) => {
        const result = drawDiagram(s.type, s.title, s.data);
        return result.ok ? checkLayout(result.svg).length : 0;
      });
      expect(Math.max(...reds)).toBeGreaterThan(0);
    });
  }
});
