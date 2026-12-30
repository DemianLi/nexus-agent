import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { TopBarActions } from '@/app/top-bar';
import { stubNarrowScreen } from '@/test/narrow-screen';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const fetch: typeof globalThis.fetch = async () =>
  Response.json({ accounts: [], creatableRoles: [], servers: [] });

function bar(admin: boolean, mcp: boolean) {
  const onOpenUsage = vi.fn();
  render(
    <TopBarActions
      admin={admin}
      mcp={mcp}
      fetch={fetch}
      onOpenUsage={onOpenUsage}
      onSignedOut={vi.fn()}
    />,
  );
  return onOpenUsage;
}
const names = () =>
  screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'));

/** `min-width` 的查詢一律不成立。 */
const narrow = (): void => {
  stubNarrowScreen();
  const matchMedia = window.matchMedia;
  vi.stubGlobal('matchMedia', (query: string) => ({ ...matchMedia(query), matches: false }));
};

test('夠寬：每顆各自一顆鈕，有權限的才有', () => {
  const onOpenUsage = bar(true, true);
  expect(names()).toEqual([
    '使用統計',
    'MCP 連線',
    '帳號管理',
    expect.stringMatching(/^目前：/u),
    '登出',
  ]);
  fireEvent.click(screen.getByRole('button', { name: '使用統計' }));
  expect(onOpenUsage).toHaveBeenCalledOnce();
  cleanup();
  bar(false, false);
  expect(names()).toEqual([expect.stringMatching(/^目前：/u), '登出']);
});

test('窄：管理員收進「更多」，項目一樣齊，按得開；一般使用者照放兩顆', async () => {
  narrow();
  const onOpenUsage = bar(true, true);
  expect(names()).toEqual(['更多']);
  const openMenu = () => fireEvent.click(screen.getByRole('button', { name: '更多' }));
  openMenu();
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
    '使用統計',
    'MCP 連線',
    '帳號管理',
    '主題：跟隨系統',
    '登出',
  ]);
  fireEvent.click(screen.getByRole('menuitem', { name: /主題/u }));
  expect(screen.getByRole('menuitem', { name: '主題：淺色' })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: '使用統計' }));
  expect(onOpenUsage).toHaveBeenCalledOnce();
  openMenu();
  fireEvent.click(await screen.findByRole('menuitem', { name: '帳號管理' }));
  expect(await screen.findByRole('dialog', { name: '帳號管理' })).toBeTruthy();
  cleanup();
  bar(false, false);
  expect(names()).toEqual([expect.stringMatching(/^目前：/u), '登出']);
});
