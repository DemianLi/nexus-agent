import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { TopBarActions } from '@/app/top-bar';
import { stubNarrowScreen } from '@/test/narrow-screen';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  fetch.mockClear();
});

const fetch = vi.fn(async (_input: RequestInfo | URL) =>
  Response.json({ accounts: [], creatableRoles: [], servers: [] }),
);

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

test.each([
  ['帳號管理', 'auth/accounts'],
  ['MCP 連線', 'admin/mcp-servers'],
])('%s：夠寬與窄都按得開、關得掉，請求走外面給的 fetch', async (name, path) => {
  for (const [stub, role] of [
    [() => undefined, 'button'],
    [narrow, 'menuitem'],
  ] as const) {
    stub();
    bar(true, true);
    if (role === 'menuitem') fireEvent.click(screen.getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole(role, { name }));
    await screen.findByRole('dialog', { name });
    await waitFor(() => expect(fetch.mock.calls.map(([input]) => String(input))).toContain(path));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name })).toBeNull());
    cleanup();
    fetch.mockClear();
  }
});

test.each([
  ['只管得到帳號', true, false, ['使用統計', '帳號管理', '主題：跟隨系統', '登出']],
  ['只管得到 MCP', false, true, ['MCP 連線', '主題：跟隨系統', '登出']],
])('窄，%s：也收進「更多」，沒權限的項目不列', (_, admin, mcp, expected) => {
  narrow();
  bar(admin, mcp);
  expect(names()).toEqual(['更多']);
  fireEvent.click(screen.getByRole('button', { name: '更多' }));
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(expected);
});
