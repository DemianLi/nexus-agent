import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SkipLink } from '@/shared/blocks/skip-link';

/**
 * 跳過連結（§8）：按下去焦點落到目標，目標只在落焦點的期間可聚焦。jsdom 沒有真的 Tab，Enter 在原生 `<a>` 上就是 click；
 * 真瀏覽器的 Tab、Enter 與外觀在 `guard/` 的 `skip-link` 子頁。
 */

afterEach(cleanup);

function page(target: React.ReactNode = <main id="conversation">對話</main>) {
  render(
    <>
      <SkipLink targetId="conversation">跳到對話</SkipLink>
      <button type="button">側欄</button>
      {target}
    </>,
  );
  return screen.getByRole('link', { name: '跳到對話' });
}

describe('SkipLink', () => {
  it('按下去焦點落到目標；網址不加 #', () => {
    const link = page();
    const before = window.location.hash;
    fireEvent.click(link);
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expect(window.location.hash).toBe(before);
  });

  it('目標只在落焦點的期間帶 tabindex="-1"：焦點離開就拿掉，點空白處不會落在它上面', () => {
    const link = page();
    const main = screen.getByRole('main');
    expect(main.hasAttribute('tabindex')).toBe(false);
    fireEvent.click(link);
    expect(main.getAttribute('tabindex')).toBe('-1');
    screen.getByRole('button', { name: '側欄' }).focus();
    expect(main.hasAttribute('tabindex')).toBe(false);
  });

  it('目標本來就停得上焦點：不動它的 tabindex', () => {
    const link = page(
      <div id="conversation" tabIndex={0}>
        對話
      </div>,
    );
    const target = screen.getByText('對話');
    fireEvent.click(link);
    expect(document.activeElement).toBe(target);
    screen.getByRole('button', { name: '側欄' }).focus();
    expect(target.getAttribute('tabindex')).toBe('0');
  });

  it('沒有目標：什麼都不做', () => {
    const link = page(null);
    link.focus();
    fireEvent.click(link);
    expect(document.activeElement).toBe(link);
  });

  it('平常是 sr-only，焦點在它上面才看得見', () => {
    const link = page();
    expect(link.className).toContain('not-focus:sr-only');
    expect(link.className).not.toMatch(/(^|\s)sr-only(\s|$)/u);
  });
});
