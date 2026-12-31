import type { UplinkResult } from '@nexus/wire';
import { UplinkTransportError } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { completeSignIn, stashExpired } from '@/features/account/handoff';
import type { AgentConnection } from '@/shared/connection/agent';
import { attachmentGate, fakeClient, frame, setSeq } from '@/test/app-harness.fixture';
import { submitPrompt } from '@/test/submit-prompt';

vi.mock('@/features/attachments/attachments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/attachments/attachments')>()),
  serverSupportsAttachments: () => attachmentGate.on,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});

function expiringConnection(times = 1, delayMs = 0) {
  setSeq(0);
  const fake = fakeClient([frame('lifecycle', [], { event: 'completed', graph_name: 'root' })]);
  const connect = ({ onSignedOut }: { readonly onSignedOut: () => void }): AgentConnection => {
    const runStart: typeof fake.client.runStart = async (): Promise<UplinkResult<'run.start'>> => {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      for (let i = 0; i < times; i += 1) onSignedOut();
      throw new UplinkTransportError(401, 'unauthorized');
    };
    return { client: { ...fake.client, runStart }, renewStreams: vi.fn() };
  };
  return { fake, connect };
}

const THREAD = 'thread-before-expiry';
const rememberThread = (threadId: string) =>
  localStorage.setItem('nexus.threads.current', JSON.stringify({ threadId }));

describe('對話中途登入失效', () => {
  it('送出時 401：暫存草稿與對話、導回登入頁；畫面上沒有框、沒有 toast、沒有 401 字樣', async () => {
    rememberThread(THREAD);
    sessionStorage.setItem('nexus.account.current', JSON.stringify('alice'));
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    const { connect } = expiringConnection();
    render(<App connect={connect} />);
    await screen.findByLabelText<HTMLTextAreaElement>('要說的話');
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('就緒'));

    submitPrompt('打到一半的一句話');
    await waitFor(() => expect(replace).toHaveBeenCalledWith('./login'));
    expect(JSON.parse(sessionStorage.getItem('nexus.account.expired') ?? 'null')).toEqual({
      account: 'alice',
      threadId: THREAD,
      draft: '打到一半的一句話',
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('[data-sonner-toast]')).toBeNull();
    expect(document.body.textContent).not.toMatch(/401|unauthorized/iu);
  });

  it('按送出才發現失效（401 隔一會兒才回）：存的是送出中的那一句，不是已清空的輸入框', async () => {
    rememberThread(THREAD);
    sessionStorage.setItem('nexus.account.current', JSON.stringify('alice'));
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    const { connect } = expiringConnection(1, 50);
    render(<App connect={connect} />);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('要說的話');
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('就緒'));

    submitPrompt('按送出那一句');
    await waitFor(() => expect(input.value).toBe(''));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('./login'));
    expect(JSON.parse(sessionStorage.getItem('nexus.account.expired') ?? 'null')).toMatchObject({
      threadId: THREAD,
      draft: '按送出那一句',
    });
  });

  it('同時好幾個 401：只導一次', async () => {
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    const { connect } = expiringConnection(3);
    render(<App connect={connect} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('就緒'));
    submitPrompt('一句話');
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  });
});

describe('登入頁回來之後', () => {
  const arrive = (loginAs: string) => {
    rememberThread(THREAD);
    sessionStorage.setItem('nexus.account.current', JSON.stringify('alice'));
    stashExpired({ threadId: THREAD, draft: '原本打的字' });
    completeSignIn(loginAs);
  };

  it('同一個帳號登回來：焦點落在輸入框，草稿放回原本那則對話', async () => {
    arrive('alice');
    const { client } = fakeClient([]);
    render(<App client={client} />);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('要說的話');
    await waitFor(() => expect(input.value).toBe('原本打的字'));
    expect(document.activeElement).toBe(input);
  });

  it('記著的對話被別的分頁換掉了：照樣開暫存裡原本那一則，草稿放回它', async () => {
    arrive('alice');
    rememberThread('thread-another-tab');
    const { client } = fakeClient([]);
    render(<App client={client} />);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('要說的話');
    await waitFor(() => expect(input.value).toBe('原本打的字'));
    expect(localStorage.getItem('nexus.threads.current')).toContain(THREAD);
  });

  it('草稿是空的、共用的目前對話是另一則：照樣開暫存裡原本那一則', async () => {
    rememberThread(THREAD);
    sessionStorage.setItem('nexus.account.current', JSON.stringify('alice'));
    stashExpired({ threadId: THREAD, draft: '' });
    completeSignIn('alice');
    rememberThread('thread-another-tab');
    const { client } = fakeClient([]);
    render(<App client={client} />);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('要說的話');
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.value).toBe('');
    expect(localStorage.getItem('nexus.threads.current')).toContain(THREAD);
  });

  it('換別的帳號登入：輸入框是空的，也不接上一個人的那則對話', async () => {
    arrive('bob');
    const { client } = fakeClient([]);
    render(<App client={client} />);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('要說的話');
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.value).toBe('');
    expect(document.body.textContent).not.toContain('原本打的字');
    expect(localStorage.getItem('nexus.threads.current')).not.toContain(THREAD);
  });

  it('一般的載入（沒有剛登入的標記）：不搶焦點', async () => {
    const { client } = fakeClient([]);
    render(<App client={client} />);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('要說的話');
    expect(document.activeElement).not.toBe(input);
  });
});

describe('頂列的登出鈕', () => {
  it('在主題鈕旁邊、跟其他圖示鈕一樣大；按下去送 auth/logout 再換到 ./login', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Response.json({ ok: true });
    });
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    const { client } = fakeClient([]);
    const { container } = render(<App client={client} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('就緒'));
    const header = container.querySelector('header')!;
    const logout = within(header).getByRole('button', { name: ACCOUNT_COPY.logout });
    const theme = within(header).getByRole('button', { name: /^目前：/ });
    expect(theme.nextElementSibling).toBe(logout);
    expect(logout.className.split(' ')).toEqual(
      expect.arrayContaining(['size-11', 'rounded-md', 'lg:size-9']),
    );
    expect(logout.className.split(' ').filter((c) => c.startsWith('rounded-'))).toEqual([
      'rounded-md',
    ]);

    fireEvent.click(logout);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('./login'));
    expect(calls).toContain('auth/logout');
  });

  it('從 bfcache 還原（登出後按上一頁）：重新載入，不把對話端回來', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    const { client } = fakeClient([]);
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('就緒'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('頂列的帳號管理鈕與 MCP 連線鈕', () => {
  const answer =
    (accounts: number, mcp = 403) =>
    async (input: RequestInfo | URL, _init?: RequestInit) =>
      String(input) === 'admin/mcp-servers'
        ? new Response(null, { status: mcp })
        : accounts === 200
          ? Response.json({ accounts: [], creatableRoles: ['user'] })
          : Response.json({ error: 'forbidden' }, { status: accounts });
  const accountCalls = (adminFetch: ReturnType<typeof vi.fn>) =>
    adminFetch.mock.calls.filter(([input]) => String(input) === 'auth/accounts').length;

  it('一般使用者（清單 403、MCP 403）：頂列沒有這兩顆鈕', async () => {
    const adminFetch = vi.fn(answer(403));
    const { client } = fakeClient([]);
    const { container } = render(<App client={client} adminFetch={adminFetch} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('就緒'));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(2));
    const header = container.querySelector('header')!;
    expect(within(header).queryByRole('button', { name: '帳號管理' })).toBeNull();
    expect(within(header).queryByRole('button', { name: 'MCP 連線' })).toBeNull();
  });

  it('管理員：在主題鈕左邊，尺寸同頂列其他圖示鈕', async () => {
    const adminFetch = vi.fn(answer(200));
    const { client } = fakeClient([]);
    const { container } = render(<App client={client} adminFetch={adminFetch} />);
    const header = container.querySelector('header')!;
    const entry = await within(header).findByRole('button', { name: '帳號管理' });
    const theme = within(header).getByRole('button', { name: /^目前：/ });
    expect(entry.nextElementSibling).toBe(theme);
    expect(entry.className.split(' ')).toEqual(
      expect.arrayContaining(['size-11', 'rounded-md', 'lg:size-9']),
    );
    expect(accountCalls(adminFetch)).toBe(1);
    expect(within(header).queryByRole('button', { name: 'MCP 連線' })).toBeNull();
  });

  it('developer-admin（MCP 204）：MCP 連線鈕在帳號管理鈕左邊，尺寸相同；載入時只送 HEAD', async () => {
    const adminFetch = vi.fn(answer(200, 204));
    const { client } = fakeClient([]);
    const { container } = render(<App client={client} adminFetch={adminFetch} />);
    const header = container.querySelector('header')!;
    const mcp = await within(header).findByRole('button', { name: 'MCP 連線' });
    const accounts = await within(header).findByRole('button', { name: '帳號管理' });
    expect(mcp.nextElementSibling).toBe(accounts);
    expect(mcp.className.split(' ')).toEqual(
      expect.arrayContaining(['size-11', 'rounded-md', 'lg:size-9']),
    );
    expect(
      adminFetch.mock.calls
        .filter(([input]) => String(input) === 'admin/mcp-servers')
        .map(([, init]) => (init as RequestInit | undefined)?.method),
    ).toEqual(['HEAD']);
  });

  it('兩個對話框打開後的請求都走 App 拿到的 adminFetch', async () => {
    const adminFetch = vi.fn(answer(200, 204));
    const globalFetch = vi.spyOn(globalThis, 'fetch');
    const { client } = fakeClient([]);
    const { container } = render(<App client={client} adminFetch={adminFetch} />);
    const header = container.querySelector('header')!;
    fireEvent.click(await within(header).findByRole('button', { name: 'MCP 連線' }));
    await waitFor(() =>
      expect(
        adminFetch.mock.calls.filter(
          ([input, init]) =>
            String(input) === 'admin/mcp-servers' && (init as RequestInit).method === 'GET',
        ),
      ).toHaveLength(1),
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(within(header).getByRole('button', { name: '帳號管理' }));
    await waitFor(() => expect(accountCalls(adminFetch)).toBe(2));
    expect(globalFetch).not.toHaveBeenCalled();
    globalFetch.mockRestore();
  });

  it('使用統計：管理員按得開，請求走 App 拿到的 adminFetch；一般使用者沒有這顆鈕', async () => {
    const adminFetch = vi.fn(answer(200));
    const globalFetch = vi.spyOn(globalThis, 'fetch');
    const { client } = fakeClient([]);
    render(<App client={client} adminFetch={adminFetch} />);
    fireEvent.click(await screen.findByRole('button', { name: '使用統計' }));
    await screen.findByRole('dialog', { name: '使用統計' });
    await waitFor(() =>
      expect(adminFetch.mock.calls.map(([input]) => String(input))).toContain(
        'admin/conversation-search',
      ),
    );
    expect(globalFetch).not.toHaveBeenCalled();
    globalFetch.mockRestore();
    cleanup();

    const refused = vi.fn(answer(403));
    render(<App client={fakeClient([]).client} adminFetch={refused} />);
    await waitFor(() => expect(refused).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: '使用統計' })).toBeNull();
  });

  it('使用統計開著時視窗變窄：關掉之後焦點在「更多」', async () => {
    let wide = true;
    const matches = (query: string) => query.includes('min-width: 640px') && wide;
    const listeners = new Map<(event: { matches: boolean }) => void, string>();
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return matches(query);
      },
      media: query,
      addEventListener: (_: string, listener: () => void) => listeners.set(listener, query),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }));
    render(<App client={fakeClient([]).client} adminFetch={vi.fn(answer(200))} />);
    fireEvent.click(await screen.findByRole('button', { name: '使用統計' }));
    await screen.findByRole('dialog', { name: '使用統計' });
    act(() => {
      wide = false;
      for (const [listener, query] of listeners) listener({ matches: matches(query) });
    });
    fireEvent.click(screen.getByRole('button', { name: '關閉' }));
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('更多'));
  });
});
