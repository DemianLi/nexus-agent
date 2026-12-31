import type { AccountListEntry, AccountRole } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ADMIN_COPY, FAILURE_TEXT } from '@/features/account-admin/copy';
import { AccountAdminDialog, useAccountAdminAccess } from '@/features/account-admin/entry';
import { axeViolations } from '@/test/axe';

type Fetch = typeof globalThis.fetch;

const BASE = Date.UTC(2026, 11, 1, 1, 0);

const MANAGES: Readonly<Record<AccountRole, readonly AccountRole[]>> = {
  user: [],
  'buyer-admin': ['user'],
  'developer-admin': ['buyer-admin', 'developer-admin'],
};

interface FakeAccount {
  id: string;
  role: AccountRole;
  disabled: boolean;
  idle: boolean;
  lastLoginAt: number | null;
  hasPendingResetToken: boolean;
}

const SEED: readonly FakeAccount[] = [
  {
    id: 'alice',
    role: 'user',
    disabled: false,
    idle: false,
    lastLoginAt: BASE,
    hasPendingResetToken: false,
  },
  {
    id: 'bob',
    role: 'user',
    disabled: true,
    idle: false,
    lastLoginAt: null,
    hasPendingResetToken: false,
  },
  {
    id: 'buyer',
    role: 'buyer-admin',
    disabled: false,
    idle: false,
    lastLoginAt: BASE,
    hasPendingResetToken: false,
  },
  {
    id: 'dev',
    role: 'developer-admin',
    disabled: false,
    idle: false,
    lastLoginAt: BASE,
    hasPendingResetToken: false,
  },
  {
    id: 'dev2',
    role: 'developer-admin',
    disabled: false,
    idle: true,
    lastLoginAt: null,
    hasPendingResetToken: true,
  },
];

interface Call {
  readonly path: string;
  readonly method: string;
  readonly contentType: string | null;
  readonly body: unknown;
}

function fakeAdminServe(
  who: string,
  options: { token?: string; creatable?: readonly AccountRole[] } = {},
) {
  const book: FakeAccount[] = SEED.map((account) => ({ ...account }));
  const calls: Call[] = [];
  const state: { status?: number; issued: number; reject?: string } = { issued: 0 };
  const actor = (): FakeAccount => book.find((account) => account.id === who) as FakeAccount;
  const mayAct = (target: FakeAccount) =>
    target.id !== who && MANAGES[actor().role].includes(target.role);

  const fetch: Fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    calls.push({
      path,
      method,
      contentType: new Headers(init?.headers).get('content-type'),
      body: init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown),
    });
    if (state.status !== undefined) return new Response('x', { status: state.status });
    if (MANAGES[actor().role].length === 0)
      return Response.json({ error: 'forbidden' }, { status: 403 });
    if (path === 'auth/accounts' && method === 'GET') {
      const accounts: AccountListEntry[] = book.map((account) => ({
        ...account,
        createdAt: BASE,
        canManage: mayAct(account),
      }));
      return Response.json({
        accounts,
        creatableRoles: options.creatable ?? MANAGES[actor().role],
      });
    }
    if (path === 'auth/accounts' && method === 'POST') {
      if (state.reject !== undefined) {
        return Response.json({ error: state.reject }, { status: 400 });
      }
      const request = JSON.parse(String(init?.body)) as { id: string; role: AccountRole };
      if (!MANAGES[actor().role].includes(request.role)) {
        return Response.json({ error: 'forbidden' }, { status: 403 });
      }
      if (book.some((account) => account.id === request.id)) {
        return Response.json({ error: 'exists' }, { status: 409 });
      }
      book.push({
        id: request.id,
        role: request.role,
        disabled: false,
        idle: false,
        lastLoginAt: null,
        hasPendingResetToken: false,
      });
      return Response.json({ ok: true });
    }
    const match = /^auth\/accounts\/([^/]+)\/(disable|enable|reset-token)$/u.exec(path);
    const target = book.find((account) => account.id === decodeURIComponent(match?.[1] ?? ''));
    if (match === null || target === undefined || !mayAct(target)) {
      return Response.json({ error: 'forbidden' }, { status: 403 });
    }
    if (match[2] === 'reset-token') {
      target.hasPendingResetToken = true;
      state.issued += 1;
      return Response.json({
        token: options.token ?? `token-${state.issued}`,
        expiresAt: BASE + 86_400_000,
      });
    }
    target.disabled = match[2] === 'disable';
    return Response.json({ ok: true });
  };
  return { fetch, calls, book, state };
}

function Header({
  fetch,
  onSignedOut = () => undefined,
}: {
  fetch: Fetch;
  onSignedOut?: () => void;
}) {
  const allowed = useAccountAdminAccess(fetch);
  const [open, setOpen] = useState(false);
  return (
    <header>
      {allowed && (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            {ADMIN_COPY.open}
          </button>
          <AccountAdminDialog
            open={open}
            onOpenChange={setOpen}
            fetch={fetch}
            onSignedOut={onSignedOut}
          />
        </>
      )}
      <button type="button">主題</button>
    </header>
  );
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function openAs(
  who: string,
  options: { token?: string; creatable?: readonly AccountRole[]; onSignedOut?: () => void } = {},
) {
  const serve = fakeAdminServe(who, options);
  const view = render(
    <Header
      fetch={serve.fetch}
      {...(options.onSignedOut ? { onSignedOut: options.onSignedOut } : {})}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: ADMIN_COPY.open }));
  const dialog = await screen.findByRole('dialog', { name: ADMIN_COPY.title });
  await within(dialog).findByRole('list', { name: ADMIN_COPY.list });
  return { serve, view, dialog };
}

function rowOf(id: string): HTMLElement {
  const list = screen.getByRole('list', { name: ADMIN_COPY.list });
  const row = within(list)
    .getAllByRole('listitem')
    .find((item) => item.querySelector('p')?.textContent === id);
  if (row === undefined) throw new Error(`清單上沒有 ${id}`);
  return row;
}

function actionButtons(): string[] {
  const list = screen.getByRole('list', { name: ADMIN_COPY.list });
  return within(list)
    .queryAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? '');
}

describe('入口：看不看得到照 serve 的角色閘', () => {
  it('一般使用者：清單被擋成 403，頂列沒有帳號管理鈕', async () => {
    const serve = fakeAdminServe('alice');
    render(<Header fetch={serve.fetch} />);
    await waitFor(() => expect(serve.calls).toHaveLength(1));
    await act(async () => undefined);
    expect(screen.queryByRole('button', { name: ADMIN_COPY.open })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(serve.calls[0]).toEqual({
      path: 'auth/accounts',
      method: 'GET',
      contentType: 'application/json',
      body: undefined,
    });
  });

  it('連不上伺服器：也不畫入口', async () => {
    const fetch: Fetch = () => Promise.reject(new TypeError('network'));
    render(<Header fetch={fetch} />);
    await act(async () => undefined);
    expect(screen.queryByRole('button', { name: ADMIN_COPY.open })).toBeNull();
  });

  it('兩種管理員都看得到入口', async () => {
    for (const who of ['buyer', 'dev']) {
      const serve = fakeAdminServe(who);
      render(<Header fetch={serve.fetch} />);
      expect(await screen.findByRole('button', { name: ADMIN_COPY.open })).toBeTruthy();
      cleanup();
    }
  });
});

describe('清單與操作鈕：只照 canManage 畫', () => {
  it('買方管理員：清單有全部帳號，只有一般使用者那幾列有操作鈕', async () => {
    await openAs('buyer');
    for (const id of ['alice', 'bob', 'buyer', 'dev', 'dev2']) expect(rowOf(id)).toBeTruthy();
    expect(actionButtons()).toEqual([
      '停用 alice',
      '發重設符記 alice',
      '啟用 bob',
      '發重設符記 bob',
    ]);
  });

  it('開發者管理員：管理員帳號（自己除外）有操作鈕，一般使用者沒有', async () => {
    await openAs('dev');
    expect(actionButtons()).toEqual([
      '停用 buyer',
      '發重設符記 buyer',
      '停用 dev2',
      '發重設符記 dev2',
    ]);
  });

  it('每列寫出角色、狀態、最近登入與待用的符記', async () => {
    await openAs('dev');
    expect(rowOf('alice').textContent).toContain('一般使用者');
    expect(rowOf('alice').textContent).toContain('啟用中');
    expect(rowOf('bob').textContent).toContain('已停用');
    expect(rowOf('bob').textContent).toContain('沒登入過');
    expect(rowOf('dev2').textContent).toContain('閒置過久，登入不了');
    expect(rowOf('dev2').textContent).toContain(ADMIN_COPY.pendingToken);
    expect(rowOf('alice').textContent).not.toContain(ADMIN_COPY.pendingToken);
  });
});

describe('停用與啟用', () => {
  it('停用之後重讀清單，狀態跟著變，按鈕換成啟用', async () => {
    const { serve } = await openAs('buyer');
    fireEvent.click(screen.getByRole('button', { name: '停用 alice' }));
    await waitFor(() => expect(rowOf('alice').textContent).toContain('已停用'));
    expect(screen.getByRole('button', { name: '啟用 alice' })).toBeTruthy();
    expect(serve.calls.map(({ path, method }) => `${method} ${path}`).slice(-2)).toEqual([
      'POST auth/accounts/alice/disable',
      'GET auth/accounts',
    ]);
    fireEvent.click(screen.getByRole('button', { name: '啟用 alice' }));
    await waitFor(() => expect(rowOf('alice').textContent).toContain('啟用中'));
  });

  it('serve 拒絕（403）：說一聲，清單照 serve 重讀', async () => {
    const { serve } = await openAs('buyer');
    serve.book.find((account) => account.id === 'alice')!.role = 'buyer-admin';
    fireEvent.click(screen.getByRole('button', { name: '停用 alice' }));
    expect(await screen.findByText(FAILURE_TEXT.forbidden)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: '停用 alice' })).toBeNull());
  });

  it('登入失效（401）：交給 onSignedOut', async () => {
    const onSignedOut = vi.fn();
    const { serve } = await openAs('buyer', { onSignedOut });
    serve.state.status = 401;
    fireEvent.click(screen.getByRole('button', { name: '停用 alice' }));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
  });
});

describe('重設符記：只顯示一次', () => {
  const TOKEN = 'one-time-reset-token-value';

  it('發出來顯示在對話框，附複製鈕；關掉之後畫面、storage 都拿不到', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await openAs('buyer', { token: TOKEN });
    fireEvent.click(screen.getByRole('button', { name: '發重設符記 alice' }));
    const tokenDialog = await screen.findByRole('dialog', {
      name: `${ADMIN_COPY.tokenTitle}：alice`,
    });
    expect(within(tokenDialog).getByLabelText<HTMLInputElement>(ADMIN_COPY.tokenLabel).value).toBe(
      TOKEN,
    );
    fireEvent.click(within(tokenDialog).getByRole('button', { name: ADMIN_COPY.copy }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(TOKEN));
    expect(
      await within(tokenDialog).findByRole('button', { name: ADMIN_COPY.copied }),
    ).toBeTruthy();

    fireEvent.click(within(tokenDialog).getByRole('button', { name: ADMIN_COPY.done }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: `${ADMIN_COPY.tokenTitle}：alice` })).toBeNull(),
    );
    expect(rowOf('alice').textContent).toContain(ADMIN_COPY.pendingToken);
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage })).not.toContain(TOKEN);
    expect(window.location.href).not.toContain(TOKEN);
  });

  it('Esc 關掉也一樣；重新打開帳號管理、重新整理（整個重掛）都拿不回來', async () => {
    const { serve, view } = await openAs('buyer', { token: TOKEN });
    fireEvent.click(screen.getByRole('button', { name: '發重設符記 alice' }));
    const tokenDialog = await screen.findByRole('dialog', {
      name: `${ADMIN_COPY.tokenTitle}：alice`,
    });
    fireEvent.keyDown(tokenDialog, { key: 'Escape' });
    await waitFor(() => expect(document.body.innerHTML).not.toContain(TOKEN));
    expect(screen.getByRole('dialog', { name: ADMIN_COPY.title })).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('dialog', { name: ADMIN_COPY.title }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.open }));
    await screen.findByRole('list', { name: ADMIN_COPY.list });
    expect(document.body.innerHTML).not.toContain(TOKEN);

    view.unmount();
    render(<Header fetch={serve.fetch} />);
    fireEvent.click(await screen.findByRole('button', { name: ADMIN_COPY.open }));
    await screen.findByRole('list', { name: ADMIN_COPY.list });
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(rowOf('alice').textContent).toContain(ADMIN_COPY.pendingToken);
  });

  it('自動複製不成（http 開的內網拿不到剪貼簿）：焦點移到欄位、選好字，欄位說明換成請自己複製', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
    await openAs('buyer', { token: TOKEN });
    fireEvent.click(screen.getByRole('button', { name: '發重設符記 alice' }));
    const tokenDialog = await screen.findByRole('dialog', {
      name: `${ADMIN_COPY.tokenTitle}：alice`,
    });
    const field = within(tokenDialog).getByLabelText<HTMLInputElement>(ADMIN_COPY.tokenLabel);
    fireEvent.click(within(tokenDialog).getByRole('button', { name: ADMIN_COPY.copy }));
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, TOKEN.length]);
    const hint = document.getElementById(field.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe(ADMIN_COPY.copyManually);
  });
});

describe('建立帳號', () => {
  it('serve 說建不了任何角色：沒有建立帳號鈕', async () => {
    await openAs('buyer', { creatable: [] });
    expect(screen.queryByRole('button', { name: ADMIN_COPY.create })).toBeNull();
  });

  it('買方管理員：角色只有一般使用者、預先選好；Enter 送出，建好之後清單有它', async () => {
    const { serve } = await openAs('buyer');
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.create }));
    const form = await screen.findByRole('dialog', { name: ADMIN_COPY.createTitle });
    const roles = within(form).getByRole('group', { name: ADMIN_COPY.role });
    expect(
      within(roles)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['一般使用者']);
    expect(
      within(roles).getByRole('button', { name: '一般使用者' }).getAttribute('aria-pressed'),
    ).toBe('true');
    const id = within(form).getByLabelText(ADMIN_COPY.id);
    await waitFor(() => expect(document.activeElement).toBe(id));
    fireEvent.change(id, { target: { value: ' carol ' } });
    const password = within(form).getByLabelText(ADMIN_COPY.password);
    fireEvent.change(password, { target: { value: 'a-long-enough-password' } });
    fireEvent.keyDown(password, { key: 'Enter' });
    fireEvent.submit(password.closest('form')!);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: ADMIN_COPY.createTitle })).toBeNull(),
    );
    await waitFor(() => expect(rowOf('carol').textContent).toContain('一般使用者'));
    expect(serve.calls.find((call) => call.method === 'POST')?.body).toEqual({
      id: 'carol',
      role: 'user',
      password: 'a-long-enough-password',
    });
  });

  it('開發者管理員：角色是兩種管理員、不預選；沒選角色說一聲、焦點到角色、不送請求', async () => {
    const { serve } = await openAs('dev');
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.create }));
    const form = await screen.findByRole('dialog', { name: ADMIN_COPY.createTitle });
    const roles = within(form).getByRole('group', { name: ADMIN_COPY.role });
    const buttons = within(roles).getAllByRole('button');
    expect(
      buttons.map((button) => [button.textContent, button.getAttribute('aria-pressed')]),
    ).toEqual([
      ['買方管理員', 'false'],
      ['開發者管理員', 'false'],
    ]);
    fireEvent.change(within(form).getByLabelText(ADMIN_COPY.id), { target: { value: 'buyer3' } });
    fireEvent.submit(within(form).getByLabelText(ADMIN_COPY.id).closest('form')!);
    expect(within(form).getByRole('alert').textContent).toBe(ADMIN_COPY.missingRole);
    expect(document.activeElement).toBe(buttons[0]);
    expect(serve.calls.filter((call) => call.method === 'POST')).toEqual([]);
  });

  it('漏填帳號或密碼：說哪一欄、焦點過去；已經有的帳號：serve 的拒絕照實說', async () => {
    await openAs('buyer');
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.create }));
    const form = await screen.findByRole('dialog', { name: ADMIN_COPY.createTitle });
    const submit = () =>
      fireEvent.submit(within(form).getByLabelText(ADMIN_COPY.id).closest('form')!);
    submit();
    expect(within(form).getByRole('alert').textContent).toBe(ADMIN_COPY.missingId);
    expect(document.activeElement).toBe(within(form).getByLabelText(ADMIN_COPY.id));
    fireEvent.change(within(form).getByLabelText(ADMIN_COPY.id), { target: { value: 'alice' } });
    submit();
    expect(within(form).getByRole('alert').textContent).toBe(ADMIN_COPY.missingPassword);
    expect(document.activeElement).toBe(within(form).getByLabelText(ADMIN_COPY.password));
    fireEvent.change(within(form).getByLabelText(ADMIN_COPY.password), {
      target: { value: 'x-long-password' },
    });
    submit();
    await waitFor(() =>
      expect(within(form).getByRole('alert').textContent).toBe(FAILURE_TEXT.exists),
    );
  });
  const openCreate = async (who: string) => {
    const opened = await openAs(who);
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.create }));
    const form = await screen.findByRole('dialog', { name: ADMIN_COPY.createTitle });
    const input = (label: string) => within(form).getByLabelText(label);
    const screenReaderState = (element: HTMLElement) => ({
      invalid: element.getAttribute('aria-invalid'),
      required: element.getAttribute('aria-required'),
      description: document.getElementById(element.getAttribute('aria-describedby') ?? '')
        ?.textContent,
    });
    const submit = () => fireEvent.submit(input(ADMIN_COPY.id).closest('form')!);
    return { ...opened, form, input, screenReaderState, submit };
  };
  const clean = { invalid: null, required: 'true', description: undefined };

  it('讀屏：載入時不報無效；漏填指到那一欄，改了就清掉', async () => {
    const { form, input, screenReaderState, submit } = await openCreate('buyer');
    expect(screenReaderState(input(ADMIN_COPY.id))).toEqual(clean);
    expect(screenReaderState(input(ADMIN_COPY.password))).toEqual(clean);
    submit();
    expect(screenReaderState(input(ADMIN_COPY.id))).toEqual({
      ...clean,
      invalid: 'true',
      description: ADMIN_COPY.missingId,
    });
    expect(screenReaderState(input(ADMIN_COPY.password))).toEqual(clean);
    fireEvent.change(input(ADMIN_COPY.id), { target: { value: 'carol' } });
    expect(within(form).getByRole('alert').textContent).toBe('');
    expect(screenReaderState(input(ADMIN_COPY.id))).toEqual(clean);
    submit();
    expect(screenReaderState(input(ADMIN_COPY.password))).toEqual({
      ...clean,
      invalid: 'true',
      description: ADMIN_COPY.missingPassword,
    });
    expect(await axeViolations(form)).toEqual([]);
    fireEvent.change(input(ADMIN_COPY.password), { target: { value: 'x' } });
    expect(within(form).getByRole('alert').textContent).toBe('');
  });

  it('讀屏：沒選角色時焦點上的那顆鈕指到錯誤，選了就清掉', async () => {
    const { form, input, submit } = await openCreate('dev');
    fireEvent.change(input(ADMIN_COPY.id), { target: { value: 'buyer3' } });
    submit();
    const [first, second] = within(within(form).getByRole('group')).getAllByRole('button');
    const description = () =>
      document.getElementById(first!.getAttribute('aria-describedby') ?? '')?.textContent;
    expect(description()).toBe(ADMIN_COPY.missingRole);
    expect(await axeViolations(form)).toEqual([]);
    fireEvent.click(second!);
    expect(within(form).getByRole('alert').textContent).toBe('');
    expect(first!.hasAttribute('aria-describedby')).toBe(false);
  });

  it.each([
    ['invalid_id', 'invalid-id', ADMIN_COPY.id],
    ['exists', 'exists', ADMIN_COPY.id],
    ['too_short', 'too-short', ADMIN_COPY.password],
  ] as const)('serve 退件 %s：指到那一欄、焦點回到那一欄', async (error, failure, label) => {
    const { serve, form, input, screenReaderState, submit } = await openCreate('buyer');
    serve.state.reject = error;
    fireEvent.change(input(ADMIN_COPY.id), { target: { value: 'Bad Name' } });
    fireEvent.change(input(ADMIN_COPY.password), { target: { value: 'x-long-password' } });
    within(form).getByRole('button', { name: ADMIN_COPY.submitCreate }).focus();
    submit();
    await waitFor(() => expect(document.activeElement).toBe(input(label)));
    expect(screenReaderState(input(label))).toEqual({
      ...clean,
      invalid: 'true',
      description: FAILURE_TEXT[failure],
    });
  });

  it('帳號格式被拒時說出規則', () => {
    expect(FAILURE_TEXT['invalid-id']).toBe(
      '帳號只能用小寫英文、數字與 . _ -，開頭要是小寫英文或數字，最長 64 字。',
    );
  });

  it('serve 退件與欄位無關（403）：欄位不報無效', async () => {
    const { serve, form, input, screenReaderState, submit } = await openCreate('buyer');
    serve.state.reject = 'forbidden';
    fireEvent.change(input(ADMIN_COPY.id), { target: { value: 'carol' } });
    fireEvent.change(input(ADMIN_COPY.password), { target: { value: 'x-long-password' } });
    submit();
    await waitFor(() =>
      expect(within(form).getByRole('alert').textContent).toBe(FAILURE_TEXT.forbidden),
    );
    expect(screenReaderState(input(ADMIN_COPY.id))).toEqual(clean);
    expect(screenReaderState(input(ADMIN_COPY.password))).toEqual(clean);
  });
});

describe('無障礙與鍵盤', () => {
  it('帳號管理、建立帳號、重設符記三個對話框 axe 零違規', async () => {
    const { dialog } = await openAs('buyer', { token: 'tok' });
    expect(await axeViolations(dialog)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.create }));
    const form = await screen.findByRole('dialog', { name: ADMIN_COPY.createTitle });
    expect(await axeViolations(form)).toEqual([]);
    fireEvent.click(within(form).getByRole('button', { name: ADMIN_COPY.cancel }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: ADMIN_COPY.createTitle })).toBeNull(),
    );
    fireEvent.click(screen.getByRole('button', { name: '發重設符記 alice' }));
    const tokenDialog = await screen.findByRole('dialog', {
      name: `${ADMIN_COPY.tokenTitle}：alice`,
    });
    expect(await axeViolations(tokenDialog)).toEqual([]);
  });

  it('入口在頂列的 Tab 順序裡；打開後焦點進對話框，操作鈕都是原生按鈕；Esc 關掉，焦點回到入口', async () => {
    const serve = fakeAdminServe('buyer');
    render(<Header fetch={serve.fetch} />);
    const entry = await screen.findByRole('button', { name: ADMIN_COPY.open });
    expect(entry.tabIndex).toBe(0);
    entry.focus();
    fireEvent.click(entry);
    const dialog = await screen.findByRole('dialog', { name: ADMIN_COPY.title });
    await within(dialog).findByRole('list', { name: ADMIN_COPY.list });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    for (const button of within(dialog).getAllByRole('button')) {
      expect(button.tagName).toBe('BUTTON');
      expect(button.tabIndex).toBe(0);
    }
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(entry));
  });
});

describe('讀不到、壞掉、重複按', () => {
  it('打開時清單回應壞掉：先說讀取中，再說沒做成、附重試；重試讀到就畫清單', async () => {
    const serve = fakeAdminServe('buyer');
    let broken = true;
    const fetch: Fetch = async (input, init) => {
      if (broken && String(input) === 'auth/accounts' && serve.calls.length > 0) {
        serve.calls.push({
          path: String(input),
          method: 'GET',
          contentType: null,
          body: undefined,
        });
        return Response.json({ accounts: 'nope' });
      }
      return serve.fetch(input, init);
    };
    render(<Header fetch={fetch} />);
    fireEvent.click(await screen.findByRole('button', { name: ADMIN_COPY.open }));
    expect(screen.getByText(ADMIN_COPY.loading)).toBeTruthy();
    expect(await screen.findByText(FAILURE_TEXT.failed)).toBeTruthy();
    expect(screen.queryByRole('list', { name: ADMIN_COPY.list })).toBeNull();
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.retry }));
    expect(await screen.findByRole('list', { name: ADMIN_COPY.list })).toBeTruthy();
  });

  it('打開時清單回 401：交給 onSignedOut', async () => {
    const serve = fakeAdminServe('buyer');
    const onSignedOut = vi.fn();
    render(<Header fetch={serve.fetch} onSignedOut={onSignedOut} />);
    const entry = await screen.findByRole('button', { name: ADMIN_COPY.open });
    serve.state.status = 401;
    fireEvent.click(entry);
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
  });

  it('發符記的回應壞掉（沒有 token）：說沒做成，不開符記對話框', async () => {
    const serve = fakeAdminServe('buyer');
    const fetch: Fetch = async (input, init) =>
      String(input).endsWith('/reset-token')
        ? Response.json({ ok: true })
        : serve.fetch(input, init);
    render(<Header fetch={fetch} />);
    fireEvent.click(await screen.findByRole('button', { name: ADMIN_COPY.open }));
    fireEvent.click(await screen.findByRole('button', { name: '發重設符記 alice' }));
    expect(await screen.findByText(FAILURE_TEXT.failed)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: `${ADMIN_COPY.tokenTitle}：alice` })).toBeNull();
  });

  it('停用連按兩次：只送一次', async () => {
    const { serve } = await openAs('buyer');
    const button = screen.getByRole('button', { name: '停用 alice' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(rowOf('alice').textContent).toContain('已停用'));
    expect(serve.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('建立連按兩次：只送一次，送出中的鈕是 aria-disabled', async () => {
    const { serve } = await openAs('buyer');
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.create }));
    const form = await screen.findByRole('dialog', { name: ADMIN_COPY.createTitle });
    fireEvent.change(within(form).getByLabelText(ADMIN_COPY.id), { target: { value: 'carol' } });
    fireEvent.change(within(form).getByLabelText(ADMIN_COPY.password), {
      target: { value: 'a-long-enough-password' },
    });
    const submit = within(form).getByRole('button', { name: ADMIN_COPY.submitCreate });
    expect(submit.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(submit);
    expect(submit.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(submit);
    await waitFor(() => expect(rowOf('carol')).toBeTruthy());
    expect(serve.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('建立時登入失效（401）：交給 onSignedOut', async () => {
    const onSignedOut = vi.fn();
    const { serve } = await openAs('buyer', { onSignedOut });
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.create }));
    const form = await screen.findByRole('dialog', { name: ADMIN_COPY.createTitle });
    fireEvent.change(within(form).getByLabelText(ADMIN_COPY.id), { target: { value: 'carol' } });
    fireEvent.change(within(form).getByLabelText(ADMIN_COPY.password), {
      target: { value: 'a-long-enough-password' },
    });
    serve.state.status = 401;
    fireEvent.click(within(form).getByRole('button', { name: ADMIN_COPY.submitCreate }));
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
  });

  it('建立帳號的對話框按 Esc：關掉，不送請求', async () => {
    const { serve } = await openAs('buyer');
    fireEvent.click(screen.getByRole('button', { name: ADMIN_COPY.create }));
    const form = await screen.findByRole('dialog', { name: ADMIN_COPY.createTitle });
    fireEvent.keyDown(form, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: ADMIN_COPY.createTitle })).toBeNull(),
    );
    expect(screen.getByRole('dialog', { name: ADMIN_COPY.title })).toBeTruthy();
    expect(serve.calls.filter((call) => call.method === 'POST')).toEqual([]);
  });
});
