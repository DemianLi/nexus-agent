import { describe, expect, it } from 'vitest';

import { changePassword, login, logout, tokenLogin } from '@/features/account/api';
import { fakeServe } from '@/test/account-serve';

describe('account api', () => {
  it('登入送 POST auth/login（相對網址、JSON、同源 cookie）', async () => {
    const seen: { input: string; init: RequestInit | undefined }[] = [];
    const outcome = await login('alice', 'pw', async (input, init) => {
      seen.push({ input: String(input), init });
      return Response.json({ mustChangePassword: false });
    });
    expect(outcome).toEqual({ kind: 'ok', mustChangePassword: false });
    expect(seen[0]?.input).toBe('auth/login');
    expect(seen[0]?.init?.method).toBe('POST');
    expect(seen[0]?.init?.credentials).toBe('same-origin');
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ id: 'alice', password: 'pw' });
  });

  it.each([
    [401, { kind: 'rejected' }],
    [403, { kind: 'rejected' }],
    [500, { kind: 'rejected' }],
    [429, { kind: 'throttled' }],
  ])('登入回 %i → %j', async (status, expected) => {
    const { fetch } = fakeServe({ 'auth/login': () => new Response('', { status }) });
    expect(await login('a', 'b', fetch)).toEqual(expected);
  });

  it('200 但本文沒有 mustChangePassword：當作失敗，不放行', async () => {
    const { fetch } = fakeServe({ 'auth/login': () => Response.json({}) });
    expect(await login('a', 'b', fetch)).toEqual({ kind: 'rejected' });
  });

  it('請求沒有出門：offline', async () => {
    expect(
      await login('a', 'b', async () => {
        throw new TypeError('Failed to fetch');
      }),
    ).toEqual({ kind: 'offline' });
  });

  it('用重設符記登入送 auth/token-login', async () => {
    const { fetch, calls } = fakeServe({
      'auth/token-login': () => Response.json({ mustChangePassword: true }),
    });
    expect(await tokenLogin('a', 'tok', fetch)).toEqual({ kind: 'ok', mustChangePassword: true });
    expect(calls[0]?.body).toEqual({ id: 'a', token: 'tok' });
  });

  it.each([
    [() => new Response(null, { status: 204 }), { kind: 'ok' }],
    [() => Response.json({ error: 'too_short' }, { status: 400 }), { kind: 'too-short' }],
    [() => Response.json({ error: 'reused' }, { status: 400 }), { kind: 'reused' }],
    [() => new Response('', { status: 401 }), { kind: 'signed-out' }],
    [() => new Response('', { status: 429 }), { kind: 'throttled' }],
    [() => new Response('', { status: 500 }), { kind: 'failed' }],
  ])('改密碼 %#', async (answer, expected) => {
    const { fetch } = fakeServe({ 'auth/password': answer });
    expect(await changePassword('new-pw', fetch)).toEqual(expected);
  });

  it('登出送 auth/logout；失敗也不拋', async () => {
    const { fetch, calls } = fakeServe({ 'auth/logout': () => new Response('', { status: 500 }) });
    await expect(logout(fetch)).resolves.toBeUndefined();
    expect(calls.map(({ path }) => path)).toEqual(['auth/logout']);
    await expect(
      logout(async () => {
        throw new TypeError('offline');
      }),
    ).resolves.toBeUndefined();
  });
});
