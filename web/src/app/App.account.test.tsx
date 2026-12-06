/** `App` 的帳號部分：對話中途登入失效時的重新登入框（草稿留著）、頂列的登出鈕、bfcache 還原時重新載入。 */
import type { UplinkResult } from '@nexus/wire';
import { UplinkTransportError } from '@nexus/wire';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from '@/app/App';
import { ACCOUNT_COPY } from '@/features/account/copy';
import type { AgentConnection } from '@/shared/connection/agent';
import { attachmentGate, fakeClient, frame, setSeq } from '@/test/app-harness.fixture';
import { axeViolations } from '@/test/axe';
import { submitPrompt } from '@/test/submit-prompt';

vi.mock('@/features/attachments/attachments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/attachments/attachments')>()),
  serverSupportsAttachments: () => attachmentGate.on,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 假的 serve 只答 `auth/login`；其他網址一律連不上（App 自己用 `fetch` 打的那幾條在這裡不重要）。 */
function stubLogin() {
  const logins: unknown[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== 'auth/login') throw new TypeError('沒有安排');
    logins.push(JSON.parse(String(init?.body)));
    return Response.json({ id: 'alice', mustChangePassword: false });
  });
  return logins;
}

/**
 * 像 `createAgentConnection` 那樣把 `onSignedOut` 接上：第一次 `run.start` 回 401（叫 `onSignedOut`、拋載體層錯誤），之後照收。
 */
function expiringConnection() {
  setSeq(0);
  const fake = fakeClient([frame('lifecycle', [], { event: 'completed', graph_name: 'root' })]);
  const renewStreams = vi.fn();
  let expired = false;
  const connect = vi.fn(
    ({ onSignedOut }: { readonly onSignedOut: () => void }): AgentConnection => {
      const runStart: typeof fake.client.runStart = async (...args): Promise<UplinkResult> => {
        if (!expired) {
          expired = true;
          onSignedOut();
          throw new UplinkTransportError(401, 'unauthorized');
        }
        return fake.client.runStart(...args);
      };
      return { client: { ...fake.client, runStart }, renewStreams };
    },
  );
  return { fake, connect, renewStreams };
}

describe('對話中途登入失效', () => {
  it('送出時 401：開重新登入框、草稿留著；登入回來框收起、換 socket（closeOpen），草稿照樣送得出去', async () => {
    const logins = stubLogin();
    const { fake, connect, renewStreams } = expiringConnection();
    render(<App connect={connect} />);
    const input = await screen.findByLabelText<HTMLTextAreaElement>('要說的話');
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('就緒'));

    submitPrompt('打到一半的一句話');
    const dialog = await screen.findByRole('dialog', { name: ACCOUNT_COPY.reloginTitle });
    await waitFor(() => expect(input.value).toBe('打到一半的一句話'));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    // 框已經講了登入失效：送出失敗不再多跳一則「被載體層擋下」的 toast。
    expect(document.querySelector('[data-sonner-toast]')).toBeNull();
    expect(await axeViolations(dialog)).toEqual([]);

    fireEvent.change(within(dialog).getByLabelText(ACCOUNT_COPY.id), {
      target: { value: 'alice' },
    });
    fireEvent.change(within(dialog).getByLabelText(ACCOUNT_COPY.password), {
      target: { value: 'pw' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: ACCOUNT_COPY.submitLogin }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(logins).toEqual([{ id: 'alice', password: 'pw' }]);
    expect(renewStreams).toHaveBeenCalledWith({ closeOpen: true });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('打到一半的一句話');

    fireEvent.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(fake.sent).toEqual(['打到一半的一句話']));
  });

  it('同時好幾個 401：只開一個框', async () => {
    stubLogin();
    setSeq(0);
    const fake = fakeClient([frame('lifecycle', [], { event: 'completed', graph_name: 'root' })]);
    const connect = ({ onSignedOut }: { readonly onSignedOut: () => void }): AgentConnection => ({
      client: {
        ...fake.client,
        runStart: async () => {
          onSignedOut();
          onSignedOut();
          throw new UplinkTransportError(401, 'unauthorized');
        },
      },
      renewStreams: () => undefined,
    });
    render(<App connect={connect} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('就緒'));
    submitPrompt('一句話');
    await screen.findByRole('dialog');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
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
