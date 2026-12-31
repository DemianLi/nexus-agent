import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { closeTopLayer, EscapeLayers, useEscapeLayer } from '@/shared/lib/escape-layers';

afterEach(cleanup);

function Layer({ close }: { readonly close: () => void }) {
  useEscapeLayer(close);
  return null;
}

test('只收最上面那一層，叫的是最新的那個函式；卸下就不算；都沒有回 false', () => {
  const layers: (() => void)[] = [];
  const [bottom, stale, top] = [vi.fn(), vi.fn(), vi.fn()];
  const page = (...closes: (() => void)[]) => (
    <EscapeLayers value={layers}>
      {closes.map((close, index) => (
        <Layer key={index} close={close} />
      ))}
    </EscapeLayers>
  );
  const { rerender } = render(page(bottom, stale));
  rerender(page(bottom, top));
  expect(closeTopLayer(layers)).toBe(true);
  expect([bottom, stale, top].map((close) => close.mock.calls.length)).toEqual([0, 0, 1]);
  rerender(page(bottom));
  expect(closeTopLayer(layers)).toBe(true);
  expect(bottom).toHaveBeenCalledOnce();
  rerender(page());
  expect(closeTopLayer(layers)).toBe(false);
});

test('外面沒有人管 Escape：照掛，沒有作用', () => {
  expect(() => render(<Layer close={vi.fn()} />)).not.toThrow();
});
