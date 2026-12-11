import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from '@/app/App';
import { fakeClient, frame, setSeq } from '@/test/app-harness.fixture';

/**
 * 獨立頁面的跳過連結（§8）。jsdom 沒有真的 Tab：「第一個 Tab 停點」量的是 DOM 順序上第一個停得上焦點的元素；
 * 真的按 Tab、Enter 在 `guard/` 的 `skip-link` 子頁。
 */

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const TABBABLE =
  'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';

function firstTabStop(): Element | undefined {
  return [...document.querySelectorAll<HTMLElement>(TABBABLE)].find(
    (el) =>
      el.tabIndex >= 0 &&
      !el.hasAttribute('disabled') &&
      !el.hasAttribute('inert') &&
      el.closest('[inert], [hidden], [aria-hidden="true"]') === null,
  );
}

describe('跳過連結', () => {
  it('還沒講話的新對話：第一個 Tab 停點是「跳到對話」，按下去焦點落在對話區（main）', async () => {
    setSeq(0);
    const { client } = fakeClient([
      frame('lifecycle', [], { event: 'completed', graph_name: 'root' }),
    ]);
    render(<App client={client} />);
    await screen.findByLabelText('要說的話');

    const link = screen.getByRole('link', { name: '跳到對話' });
    expect(firstTabStop()).toBe(link);
    fireEvent.click(link);
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });
});
