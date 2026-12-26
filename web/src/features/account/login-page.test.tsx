import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ACCOUNT_COPY } from '@/features/account/copy';
import { peekArrival, stashExpired } from '@/features/account/handoff';
import { LoginPage } from '@/features/account/login-page';
import { fakeServe } from '@/test/account-serve';
import { axeViolations } from '@/test/axe';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
});

function field(name: string): HTMLInputElement {
  return screen.getByLabelText(name);
}

function type(name: string, value: string) {
  fireEvent.change(field(name), { target: { value } });
}

/** 在目前有焦點的欄位按 Enter：jsdom 不做隱式送出，這裡照瀏覽器的規則送出焦點所在的表單。 */
function pressEnter() {
  const active = document.activeElement;
  if (!(active instanceof HTMLInputElement) || active.form === null) {
    throw new Error('焦點不在表單欄位上');
  }
  fireEvent.keyDown(active, { key: 'Enter' });
  fireEvent.submit(active.form);
}

/** 可以 Tab 到的元素，照 Tab 順序（全都沒有正的 tabindex，所以就是文件順序）。 */
function tabOrder(): string[] {
  return [...document.querySelectorAll<HTMLElement>('input, button, a[href], [tabindex]')]
    .filter((element) => element.tabIndex >= 0 && !element.hasAttribute('disabled'))
    .map((element) =>
      element instanceof HTMLInputElement
        ? `input:${element.labels?.[0]?.textContent ?? ''}`
        : `button:${element.textContent}`,
    );
}

function screenReaderState(name: string) {
  const input = field(name);
  return {
    invalid: input.getAttribute('aria-invalid'),
    required: input.getAttribute('aria-required'),
    description: (input.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? `找不到 ${id}`),
  };
}

const CLEAN = { invalid: null, required: 'true', description: [] };
const invalid = (...description: string[]) => ({ ...CLEAN, invalid: 'true', description });

const clickSubmit = (name: string = ACCOUNT_COPY.submitLogin) =>
  fireEvent.click(screen.getByRole('button', { name }));

describe('登入頁', () => {
  it('登入成功（不用換密碼）：換到對話頁', async () => {
    const navigate = vi.fn();
    const { fetch, calls } = fakeServe({
      'auth/login': () => Response.json({ id: 'alice', mustChangePassword: false }),
    });
    render(<LoginPage fetch={fetch} navigate={navigate} />);
    type(ACCOUNT_COPY.id, ' alice ');
    type(ACCOUNT_COPY.password, 'secret');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('./'));
    expect(calls).toEqual([{ path: 'auth/login', body: { id: 'alice', password: 'secret' } }]);
  });

  it('帳號不在與密碼錯：畫面上是同一句，放在常駐的 role="alert" 裡', async () => {
    const texts: string[] = [];
    for (const id of ['nobody', 'alice']) {
      const { fetch } = fakeServe({
        'auth/login': () => Response.json({ error: 'unauthorized' }, { status: 401 }),
      });
      render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toBe('');
      type(ACCOUNT_COPY.id, id);
      type(ACCOUNT_COPY.password, 'wrong');
      fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
      await waitFor(() => expect(alert.textContent).not.toBe(''));
      expect(screen.getByRole('alert')).toBe(alert);
      texts.push(alert.textContent);
      cleanup();
    }
    expect(texts).toEqual([ACCOUNT_COPY.loginFailed, ACCOUNT_COPY.loginFailed]);
  });

  it.each([
    [500, ACCOUNT_COPY.loginFailed],
    [429, ACCOUNT_COPY.throttled],
  ])('回 %i：%s', async (status, text) => {
    const { fetch } = fakeServe({ 'auth/login': () => new Response('', { status }) });
    render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(text));
  });

  it('連不上：另一句', async () => {
    render(
      <LoginPage
        fetch={async () => {
          throw new TypeError('Failed to fetch');
        }}
        navigate={vi.fn()}
      />,
    );
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.offline));
  });

  it('送出中：送出鈕是 aria-disabled（不是 disabled，焦點不會掉），再按也不會送第二次', async () => {
    let answer: (response: Response) => void = () => undefined;
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'pw');
    const submit = screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin });
    fireEvent.click(submit);
    await waitFor(() => expect(submit.getAttribute('aria-disabled')).toBe('true'));
    expect(submit.hasAttribute('disabled')).toBe(false);
    fireEvent.click(submit);
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer(new Response('', { status: 401 }));
      await Promise.resolve();
    });
    await waitFor(() => expect(submit.hasAttribute('aria-disabled')).toBe(false));
  });

  it('漏填：說哪一欄，焦點移過去，不送請求', () => {
    const fetch = vi.fn();
    render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    type(ACCOUNT_COPY.id, 'alice');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.missingPassword);
    expect(document.activeElement).toBe(field(ACCOUNT_COPY.password));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('鍵盤走完整個登入：焦點從帳號開始，Tab 順序是帳號→密碼→送出→改用符記，Enter 送出', async () => {
    const navigate = vi.fn();
    const { fetch } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: false }),
    });
    render(<LoginPage fetch={fetch} navigate={navigate} />);
    expect(document.activeElement).toBe(field(ACCOUNT_COPY.id));
    expect(tabOrder()).toEqual([
      `input:${ACCOUNT_COPY.id}`,
      `input:${ACCOUNT_COPY.password}`,
      `button:${ACCOUNT_COPY.submitLogin}`,
      `button:${ACCOUNT_COPY.useToken}`,
    ]);
    expect(field(ACCOUNT_COPY.id).autocomplete).toBe('username');
    expect(field(ACCOUNT_COPY.password).autocomplete).toBe('current-password');
    type(ACCOUNT_COPY.id, 'alice');
    field(ACCOUNT_COPY.password).focus();
    type(ACCOUNT_COPY.password, 'pw');
    pressEnter();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('./'));
  });

  it('axe：登入表單與失敗訊息都沒有違規', async () => {
    const { fetch } = fakeServe({ 'auth/login': () => new Response('', { status: 401 }) });
    const { container } = render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    expect(await axeViolations(container)).toEqual([]);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).not.toBe(''));
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('登入頁：用重設符記登入', () => {
  const toToken = () =>
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.useToken }));

  it('切過去：標題與說明換掉，第二欄是重設符記，焦點回到帳號欄；Tab 順序是帳號→符記→送出→改用密碼', () => {
    render(<LoginPage fetch={fakeServe({}).fetch} navigate={vi.fn()} />);
    toToken();
    expect(screen.getByRole('heading', { name: ACCOUNT_COPY.tokenTitle })).toBeTruthy();
    expect(screen.getByText(ACCOUNT_COPY.tokenHint)).toBeTruthy();
    expect(document.activeElement).toBe(field(ACCOUNT_COPY.id));
    expect(field(ACCOUNT_COPY.token).autocomplete).toBe('one-time-code');
    expect(field(ACCOUNT_COPY.token).type).toBe('password');
    expect(tabOrder()).toEqual([
      `input:${ACCOUNT_COPY.id}`,
      `input:${ACCOUNT_COPY.token}`,
      `button:${ACCOUNT_COPY.submitLogin}`,
      `button:${ACCOUNT_COPY.usePassword}`,
    ]);
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.usePassword }));
    expect(screen.getByRole('heading', { name: ACCOUNT_COPY.loginTitle })).toBeTruthy();
    expect(field(ACCOUNT_COPY.password)).toBeTruthy();
  });

  it('送 auth/token-login；serve 要求換密碼，改好才換頁', async () => {
    const navigate = vi.fn();
    const { fetch, calls } = fakeServe({
      'auth/token-login': () => Response.json({ id: 'alice', mustChangePassword: true }),
      'auth/password': () => Response.json({ ok: true }),
    });
    render(<LoginPage fetch={fetch} navigate={navigate} />);
    toToken();
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.token, 'one-time');
    field(ACCOUNT_COPY.token).focus();
    pressEnter();
    await screen.findByRole('heading', { name: ACCOUNT_COPY.passwordTitle });
    expect(screen.getByText(ACCOUNT_COPY.passwordHint)).toBeTruthy();
    expect(screen.queryByText(ACCOUNT_COPY.tokenHint)).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    type(ACCOUNT_COPY.newPassword, 'brand-new-pw');
    type(ACCOUNT_COPY.confirmPassword, 'brand-new-pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitPassword }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('./'));
    expect(calls).toEqual([
      { path: 'auth/token-login', body: { id: 'alice', token: 'one-time' } },
      { path: 'auth/password', body: { password: 'brand-new-pw' } },
    ]);
  });

  it('符記不對、用過或過期（401）：只有一句，分不出原因；漏填符記說一聲、不送', async () => {
    const { fetch, calls } = fakeServe({
      'auth/token-login': () => new Response('', { status: 401 }),
    });
    const { container } = render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    toToken();
    type(ACCOUNT_COPY.id, 'alice');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.missingToken);
    expect(document.activeElement).toBe(field(ACCOUNT_COPY.token));
    expect(calls).toEqual([]);
    type(ACCOUNT_COPY.token, 'wrong');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.tokenFailed),
    );
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('登入頁：登入失效被導回來', () => {
  const stash = (account: string | null) => {
    if (account !== null) sessionStorage.setItem('nexus.account.current', JSON.stringify(account));
    stashExpired({ threadId: 't-1', draft: '打到一半' });
  };
  const signIn = async (id: string, navigate: () => void) => {
    const { fetch } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: false }),
    });
    render(<LoginPage fetch={fetch} navigate={navigate} />);
    type(ACCOUNT_COPY.id, id);
    type(ACCOUNT_COPY.password, 'pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('./'));
  };

  it('一般進來的登入頁沒有失效的說明；導回來的有，而且沒有 401 字樣', () => {
    const first = render(<LoginPage fetch={fakeServe({}).fetch} navigate={vi.fn()} />);
    expect(screen.queryByText(ACCOUNT_COPY.expiredHint)).toBeNull();
    first.unmount();
    stash('alice');
    render(<LoginPage fetch={fakeServe({}).fetch} navigate={vi.fn()} />);
    expect(screen.getByText(ACCOUNT_COPY.expiredHint)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/401|unauthorized/iu);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('同一個帳號登回來：草稿與那則對話交給對話頁，記著的那則對話不動', async () => {
    stash('alice');
    await signIn('alice', vi.fn());
    expect(peekArrival()).toEqual({ restore: { threadId: 't-1', draft: '打到一半' } });
  });

  it('換別的帳號登入：草稿丟掉，標上換了人（對話頁據此忘掉上一個人那則對話）', async () => {
    stash('alice');
    await signIn('bob', vi.fn());
    expect(peekArrival()).toEqual({ accountChanged: true });
    expect(sessionStorage.getItem('nexus.account.expired')).toBeNull();
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toContain('打到一半');
  });

  it('不知道失效前是誰：登回來不放回草稿，也當成換了人（忘掉記著的那則對話）', async () => {
    stash(null);
    await signIn('alice', vi.fn());
    expect(peekArrival()).toEqual({ accountChanged: true });
  });
});

describe('登入頁：要換密碼', () => {
  it('serve 要求換密碼：改密碼之前不換頁，改好才換', async () => {
    const navigate = vi.fn();
    const { fetch, calls } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: true }),
      'auth/password': () => Response.json({ ok: true }),
    });
    render(<LoginPage fetch={fetch} navigate={navigate} />);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'reset-123');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));

    await screen.findByRole('heading', { name: ACCOUNT_COPY.passwordTitle });
    expect(navigate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field(ACCOUNT_COPY.newPassword));
    expect(field(ACCOUNT_COPY.newPassword).autocomplete).toBe('new-password');

    type(ACCOUNT_COPY.newPassword, 'brand-new-pw');
    type(ACCOUNT_COPY.confirmPassword, 'brand-new-pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitPassword }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('./'));
    expect(calls.map(({ path }) => path)).toEqual(['auth/login', 'auth/password']);
    expect(calls[0]?.body).toEqual({ id: 'alice', password: 'reset-123' });
    expect(calls[1]?.body).toEqual({ password: 'brand-new-pw' });
  });

  it.each([
    ['too_short', ACCOUNT_COPY.tooShort],
    ['reused', ACCOUNT_COPY.reused],
  ])('新密碼被退（%s）：說原因、不換頁', async (error, text) => {
    const navigate = vi.fn();
    const { fetch } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: true }),
      'auth/password': () => Response.json({ error }, { status: 400 }),
    });
    render(<LoginPage fetch={fetch} navigate={navigate} />);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'tok');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await screen.findByRole('heading', { name: ACCOUNT_COPY.passwordTitle });
    type(ACCOUNT_COPY.newPassword, 'x');
    type(ACCOUNT_COPY.confirmPassword, 'x');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitPassword }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(text));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('兩次新密碼不一樣：不送，焦點落在確認欄', async () => {
    const { fetch, calls } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: true }),
    });
    render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'tok');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await screen.findByRole('heading', { name: ACCOUNT_COPY.passwordTitle });
    type(ACCOUNT_COPY.newPassword, 'one-password');
    type(ACCOUNT_COPY.confirmPassword, 'another-one');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitPassword }));
    expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.mismatch);
    expect(document.activeElement).toBe(field(ACCOUNT_COPY.confirmPassword));
    expect(calls).toHaveLength(1);
  });

  it('改密碼時登入失效：回到登入那一步並說一聲', async () => {
    const { fetch } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: true }),
      'auth/password': () => new Response('', { status: 401 }),
    });
    render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'tok');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await screen.findByRole('heading', { name: ACCOUNT_COPY.passwordTitle });
    type(ACCOUNT_COPY.newPassword, 'pw-pw-pw');
    type(ACCOUNT_COPY.confirmPassword, 'pw-pw-pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitPassword }));
    await screen.findByRole('heading', { name: ACCOUNT_COPY.loginTitle });
    expect(document.activeElement).toBe(field(ACCOUNT_COPY.id));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.expired));
  });

  it('axe：改密碼表單沒有違規', async () => {
    const { fetch } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: true }),
    });
    const { container } = render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'tok');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await screen.findByRole('heading', { name: ACCOUNT_COPY.passwordTitle });
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('登入頁：讀屏聽得到欄位的錯誤與說明', () => {
  it('載入時兩欄必填、不報成無效', () => {
    render(<LoginPage fetch={fakeServe({}).fetch} navigate={vi.fn()} />);
    expect(screenReaderState(ACCOUNT_COPY.id)).toEqual(CLEAN);
    expect(screenReaderState(ACCOUNT_COPY.password)).toEqual(CLEAN);
  });

  it('漏填：只有那一欄無效、指到錯誤；改了它就清掉，改別欄不清', () => {
    render(<LoginPage fetch={vi.fn()} navigate={vi.fn()} />);
    clickSubmit();
    expect(screenReaderState(ACCOUNT_COPY.id)).toEqual(invalid(ACCOUNT_COPY.missingId));
    expect(screenReaderState(ACCOUNT_COPY.password)).toEqual(CLEAN);
    type(ACCOUNT_COPY.password, 'pw');
    expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.missingId);
    type(ACCOUNT_COPY.id, 'a');
    expect(screen.getByRole('alert').textContent).toBe('');
    expect(screenReaderState(ACCOUNT_COPY.id)).toEqual(CLEAN);
  });

  it.each([ACCOUNT_COPY.id, ACCOUNT_COPY.password])(
    '帳號或密碼不對（401）：兩欄都無效；改「%s」就整句清掉',
    async (edited) => {
      const { fetch } = fakeServe({ 'auth/login': () => new Response('', { status: 401 }) });
      const { container } = render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
      type(ACCOUNT_COPY.id, 'alice');
      type(ACCOUNT_COPY.password, 'wrong');
      clickSubmit();
      await waitFor(() =>
        expect(screenReaderState(ACCOUNT_COPY.id)).toEqual(invalid(ACCOUNT_COPY.loginFailed)),
      );
      expect(screenReaderState(ACCOUNT_COPY.password)).toEqual(invalid(ACCOUNT_COPY.loginFailed));
      expect(await axeViolations(container)).toEqual([]);
      type(edited, 'x');
      expect(screen.getByRole('alert').textContent).toBe('');
      expect(screenReaderState(ACCOUNT_COPY.id)).toEqual(CLEAN);
      expect(screenReaderState(ACCOUNT_COPY.password)).toEqual(CLEAN);
    },
  );

  it('429：是整張表單的事，欄位不報無效、打字不清掉', async () => {
    const { fetch } = fakeServe({ 'auth/login': () => new Response('', { status: 429 }) });
    render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'pw');
    clickSubmit();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.throttled));
    expect(screenReaderState(ACCOUNT_COPY.id)).toEqual(CLEAN);
    type(ACCOUNT_COPY.password, 'pw2');
    expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.throttled);
  });

  it('失效被導回來與重設符記的說明句掛在帳號欄；出錯時說明與錯誤都在', () => {
    stashExpired({ threadId: 't-1', draft: '' });
    render(<LoginPage fetch={vi.fn()} navigate={vi.fn()} />);
    expect(screenReaderState(ACCOUNT_COPY.id).description).toEqual([ACCOUNT_COPY.expiredHint]);
    expect(screenReaderState(ACCOUNT_COPY.password).description).toEqual([]);
    clickSubmit();
    expect(screenReaderState(ACCOUNT_COPY.id)).toEqual(
      invalid(ACCOUNT_COPY.expiredHint, ACCOUNT_COPY.missingId),
    );
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.useToken }));
    expect(screenReaderState(ACCOUNT_COPY.id).description).toEqual([ACCOUNT_COPY.tokenHint]);
  });

  const toPasswordStep = async (rejection: string) => {
    const { fetch } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: true }),
      'auth/password': () => Response.json({ error: rejection }, { status: 400 }),
    });
    const view = render(<LoginPage fetch={fetch} navigate={vi.fn()} />);
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'tok');
    clickSubmit();
    await screen.findByRole('heading', { name: ACCOUNT_COPY.passwordTitle });
    return view;
  };

  it('改密碼：漏填指到新密碼欄、不一樣指到確認欄，改了該欄就清掉', async () => {
    const { container } = await toPasswordStep('reused');
    expect(screenReaderState(ACCOUNT_COPY.newPassword)).toEqual(CLEAN);
    expect(screenReaderState(ACCOUNT_COPY.confirmPassword)).toEqual(CLEAN);
    clickSubmit(ACCOUNT_COPY.submitPassword);
    expect(screenReaderState(ACCOUNT_COPY.newPassword)).toEqual(
      invalid(ACCOUNT_COPY.missingNewPassword),
    );
    type(ACCOUNT_COPY.newPassword, 'one-password');
    expect(screenReaderState(ACCOUNT_COPY.newPassword)).toEqual(CLEAN);
    clickSubmit(ACCOUNT_COPY.submitPassword);
    expect(screenReaderState(ACCOUNT_COPY.confirmPassword)).toEqual(invalid(ACCOUNT_COPY.mismatch));
    expect(screenReaderState(ACCOUNT_COPY.newPassword)).toEqual(CLEAN);
    expect(await axeViolations(container)).toEqual([]);
    type(ACCOUNT_COPY.confirmPassword, 'one');
    expect(screen.getByRole('alert').textContent).toBe('');
    expect(screenReaderState(ACCOUNT_COPY.confirmPassword)).toEqual(CLEAN);
  });

  it.each([
    ['too_short', ACCOUNT_COPY.tooShort],
    ['reused', ACCOUNT_COPY.reused],
  ])('改密碼被退（%s）：指到新密碼欄', async (rejection, text) => {
    await toPasswordStep(rejection);
    type(ACCOUNT_COPY.newPassword, 'x');
    type(ACCOUNT_COPY.confirmPassword, 'x');
    clickSubmit(ACCOUNT_COPY.submitPassword);
    await waitFor(() => expect(screenReaderState(ACCOUNT_COPY.newPassword)).toEqual(invalid(text)));
    expect(screenReaderState(ACCOUNT_COPY.confirmPassword)).toEqual(CLEAN);
  });
});
