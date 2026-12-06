import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ACCOUNT_COPY } from '@/features/account/copy';
import { LogoutButton } from '@/features/account/logout-button';
import { fakeServe } from '@/test/account-serve';

afterEach(cleanup);

describe('登出鈕', () => {
  it.each([
    ['成功', () => Response.json({ ok: true })],
    ['失敗', () => new Response('', { status: 500 })],
  ])('送 auth/logout，%s都換到 ./login', async (_, answer) => {
    const navigate = vi.fn();
    const { fetch, calls } = fakeServe({ 'auth/logout': answer });
    render(<LogoutButton fetch={fetch} navigate={navigate} />);
    fireEvent.click(screen.getByRole('button', { name: ACCOUNT_COPY.logout }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('./login'));
    expect(calls.map(({ path }) => path)).toEqual(['auth/logout']);
  });

  it('連不上也換頁；連按只送一次', async () => {
    const navigate = vi.fn();
    const fetch = vi.fn(async () => {
      throw new TypeError('offline');
    });
    render(<LogoutButton fetch={fetch} navigate={navigate} />);
    const button = screen.getByRole('button', { name: ACCOUNT_COPY.logout });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('./login'));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});
