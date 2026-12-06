import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ACCOUNT_COPY } from '@/features/account/copy';
import { ReloginDialog } from '@/features/account/relogin-dialog';
import { fakeServe } from '@/test/account-serve';
import { axeViolations } from '@/test/axe';

afterEach(cleanup);

function type(name: string, value: string) {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}

/** 一個輸入框加上重新登入框，像 App 那樣由外面開關。 */
function Host({ fetch, onSignedIn }: { fetch: typeof globalThis.fetch; onSignedIn?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <label htmlFor="draft">草稿</label>
      <textarea id="draft" defaultValue="" />
      <button type="button" onClick={() => setOpen(true)}>
        失效
      </button>
      <ReloginDialog
        open={open}
        fetch={fetch}
        onSignedIn={() => {
          onSignedIn?.();
          setOpen(false);
        }}
      />
    </>
  );
}

describe('重新登入框', () => {
  it('打開時沒有關閉鈕；Esc 不關', async () => {
    const { fetch } = fakeServe({});
    render(<Host fetch={fetch} />);
    fireEvent.click(screen.getByRole('button', { name: '失效' }));
    const dialog = await screen.findByRole('dialog', { name: ACCOUNT_COPY.reloginTitle });
    expect(screen.queryByRole('button', { name: /關閉|close/i })).toBeNull();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: ACCOUNT_COPY.reloginTitle })).toBe(dialog);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('登入成功：叫 onSignedIn、框收起，焦點還給打開前的輸入框，輸入框裡的字還在', async () => {
    const onSignedIn = vi.fn();
    const { fetch } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: false }),
    });
    render(<Host fetch={fetch} onSignedIn={onSignedIn} />);
    const draft = screen.getByLabelText<HTMLTextAreaElement>('草稿');
    fireEvent.change(draft, { target: { value: '打到一半' } });
    draft.focus();
    fireEvent.click(screen.getByRole('button', { name: '失效' }));
    await screen.findByRole('dialog');
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(draft));
    expect(draft.value).toBe('打到一半');
  });

  it('打開時聚焦的鈕收起時已停用（按送出鈕觸發）：焦點改給 fallbackFocus，不掉到 BODY', async () => {
    const { fetch } = fakeServe({
      'auth/login': () => Response.json({ mustChangePassword: false }),
    });
    function SendHost() {
      const [open, setOpen] = useState(false);
      const [sent, setSent] = useState(false);
      return (
        <>
          <textarea aria-label="草稿" defaultValue="" />
          <button
            type="button"
            disabled={sent}
            onClick={() => {
              setSent(true);
              setOpen(true);
            }}
          >
            送出
          </button>
          <ReloginDialog
            open={open}
            fetch={fetch}
            onSignedIn={() => setOpen(false)}
            fallbackFocus={() => document.querySelector<HTMLElement>('textarea')}
          />
        </>
      );
    }
    render(<SendHost />);
    const send = screen.getByRole('button', { name: '送出' });
    send.focus();
    fireEvent.click(send);
    await screen.findByRole('dialog');
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('草稿')));
  });

  it('登入失敗：框留著，說同一句', async () => {
    const { fetch } = fakeServe({ 'auth/login': () => new Response('', { status: 401 }) });
    render(<Host fetch={fetch} />);
    fireEvent.click(screen.getByRole('button', { name: '失效' }));
    await screen.findByRole('dialog');
    type(ACCOUNT_COPY.id, 'alice');
    type(ACCOUNT_COPY.password, 'pw');
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.submitLogin }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(ACCOUNT_COPY.loginFailed),
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('axe：框沒有違規', async () => {
    const { fetch } = fakeServe({});
    render(<Host fetch={fetch} />);
    fireEvent.click(screen.getByRole('button', { name: '失效' }));
    const dialog = await screen.findByRole('dialog');
    expect(await axeViolations(dialog)).toEqual([]);
  });
});
