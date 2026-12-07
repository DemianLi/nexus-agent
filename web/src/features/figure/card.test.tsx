import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FigureCard } from '@/features/figure/card';
import { axeViolations } from '@/test/axe';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100" role="img" aria-label="營收"><title>營收</title><rect x="0" y="0" width="200" height="100" fill="#FBFAF7"/></svg>';

afterEach(cleanup);

describe('FigureCard', () => {
  it('把圖當 <img> 顯示，點一下看原圖', () => {
    render(<FigureCard figure={{ type: 'bar', title: '營收', svg: SVG }} />);
    const img = screen.getByTestId('figure-image') as HTMLImageElement;
    expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    expect(img.getAttribute('alt')).toBe('營收');
    fireEvent.click(screen.getByRole('button', { name: '看原圖：營收' }));
    expect(screen.getByTestId('figure-image-full')).toBeTruthy();
  });

  it('選單有複製與三種下載', async () => {
    render(<FigureCard figure={{ type: 'bar', title: '營收', svg: SVG }} />);
    const trigger = screen.getByRole('button', { name: '「營收」的選項' });
    fireEvent.click(trigger);
    for (const name of ['複製為圖片', '下載 SVG', '下載 PNG', '下載 JPG']) {
      expect(await screen.findByRole('button', { name })).toBeTruthy();
    }
  });

  it('不能顯示的圖畫一句原因、沒有選單', () => {
    render(<FigureCard figure={{ type: 'bar', title: '營收', withheld: '圖太大，沒有顯示。' }} />);
    expect(screen.getByTestId('figure-withheld').textContent).toBe('圖太大，沒有顯示。');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('沒有無障礙違規', async () => {
    const { container } = render(<FigureCard figure={{ type: 'bar', title: '營收', svg: SVG }} />);
    expect(await axeViolations(container)).toEqual([]);
  });
});
