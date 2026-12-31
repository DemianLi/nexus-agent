import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRef, useRef, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { TopBarActions } from '@/app/top-bar';
import { UsageDialog } from '@/app/usage/dialog';
import { stubNarrowScreen } from '@/test/narrow-screen';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  fetch.mockReset().mockImplementation(empty);
});

const empty = async (_input: RequestInfo | URL): Promise<Response> =>
  Response.json({ accounts: [], creatableRoles: [], servers: [] });
const fetch = vi.fn(empty);

const usageButton = createRef<HTMLButtonElement>();
function bar(admin: boolean, mcp: boolean) {
  const onOpenUsage = vi.fn();
  render(
    <TopBarActions
      admin={admin}
      mcp={mcp}
      fetch={fetch}
      onOpenUsage={onOpenUsage}
      usageButton={usageButton}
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

/** 視窗寬度變了：回傳的函式切換是不是夠寬。 */
function resizable(wide: boolean): (wide: boolean) => void {
  const listeners = new Set<() => void>();
  const query = {
    matches: wide,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  };
  vi.stubGlobal('matchMedia', () => query);
  return (next) =>
    act(() => {
      query.matches = next;
      for (const listener of listeners) listener();
    });
}

test('夠寬：每顆各自一顆鈕，有權限的才有', () => {
  const onOpenUsage = bar(true, true);
  expect(names()).toEqual([
    '使用統計',
    'MCP 連線',
    '帳號管理',
    expect.stringMatching(/^目前：/u),
    '登出',
  ]);
  for (const name of ['使用統計', 'MCP 連線', '帳號管理']) {
    expect(screen.getByRole('button', { name }).getAttribute('aria-haspopup')).toBe('dialog');
  }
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

describe.each([
  ['寬變窄', true],
  ['窄變寬', false],
])('對話框開著時跨過 640：%s', (_, wide) => {
  const open = (name: string): void => {
    if (wide) return void fireEvent.click(screen.getByRole('button', { name }));
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name }));
  };
  const close = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

  test('發出來的重設符記還在；關掉之後焦點在現在的那顆鈕', async () => {
    const resize = resizable(wide);
    fetch.mockImplementation(async (input) =>
      String(input).endsWith('reset-token')
        ? Response.json({ token: 'only-once', expiresAt: 0 })
        : Response.json({
            accounts: [
              {
                id: 'alice',
                role: 'user',
                disabled: false,
                idle: false,
                lastLoginAt: null,
                hasPendingResetToken: false,
                createdAt: 0,
                canManage: true,
              },
            ],
            creatableRoles: [],
          }),
    );
    bar(true, true);
    open('帳號管理');
    fireEvent.click(await screen.findByRole('button', { name: '發重設符記 alice' }));
    const token = await screen.findByDisplayValue('only-once');
    resize(!wide);
    expect(screen.getByDisplayValue('only-once')).toBe(token);
    close();
    await waitFor(() => expect(screen.queryByDisplayValue('only-once')).toBeNull());
    await screen.findByRole('dialog', { name: '帳號管理' });
    close();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('aria-label')).toBe(wide ? '更多' : '帳號管理'),
    );
  });

  test('MCP 連線也一樣；使用統計的焦點也交給現在的那顆鈕', async () => {
    const resize = resizable(wide);
    bar(true, true);
    open('MCP 連線');
    const dialog = await screen.findByRole('dialog', { name: 'MCP 連線' });
    resize(!wide);
    expect(screen.getByRole('dialog', { name: 'MCP 連線' })).toBe(dialog);
    close();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('aria-label')).toBe(wide ? '更多' : 'MCP 連線'),
    );
    expect(usageButton.current?.getAttribute('aria-label')).toBe(wide ? '更多' : '使用統計');
  });
});

test.each([
  ['寬', true, true, '使用統計'],
  ['窄', false, false, '更多'],
  ['開著時寬變窄', true, false, '更多'],
  ['開著時窄變寬', false, true, '使用統計'],
])('使用統計關掉之後，焦點在打開它的那顆鈕：%s', async (_, before, after, button) => {
  const resize = resizable(before);
  function Host() {
    const [open, setOpen] = useState(false);
    const opener = useRef<HTMLButtonElement>(null);
    return (
      <>
        <TopBarActions
          admin
          mcp
          fetch={fetch}
          onOpenUsage={() => setOpen(true)}
          usageButton={opener}
          onSignedOut={vi.fn()}
        />
        <UsageDialog
          open={open}
          onOpenChange={setOpen}
          finalFocus={opener}
          fetch={fetch}
          onSignedOut={vi.fn()}
        />
      </>
    );
  }
  render(<Host />);
  if (!before) fireEvent.click(screen.getByRole('button', { name: '更多' }));
  fireEvent.click(screen.getByRole(before ? 'button' : 'menuitem', { name: '使用統計' }));
  await screen.findByRole('dialog', { name: '使用統計' });
  resize(after);
  fireEvent.click(screen.getByRole('button', { name: '關閉' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe(button));
});

test('「更多」裡的登出：送出登出', () => {
  narrow();
  const globalFetch = vi.fn(() => new Promise<Response>(() => undefined));
  vi.stubGlobal('fetch', globalFetch);
  bar(true, false);
  fireEvent.click(screen.getByRole('button', { name: '更多' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '登出' }));
  expect(globalFetch).toHaveBeenCalledWith('auth/logout', expect.anything());
});
