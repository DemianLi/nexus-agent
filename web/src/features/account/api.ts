/**
 * 帳號的四個端點：登入、用重設符記登入、改密碼、登出。都是 POST、JSON 本文，登入狀態在 serve 設的 cookie 裡。
 *
 * **網址一律相對、不帶前導斜線**（`auth/login`）：從 `/login` 與 `/` 解出來都是 `/auth/login`，掛在反向代理的子路徑底下
 * （`/nexus/login`）也解到 `/nexus/auth/login`。
 *
 * 回傳的結果只分到畫面需要的程度：登入失敗不分帳號不在、密碼錯、停用或鎖定（serve 也不分，一律 401）。
 *
 * @module
 */

export type Fetch = typeof globalThis.fetch;

/** 登入或用重設符記登入的結果。`rejected` 是 401 與其他認不得的回應，`throttled` 是 429，`offline` 是請求沒有出門或沒有回來。 */
export type LoginOutcome =
  | { readonly kind: 'ok'; readonly mustChangePassword: boolean }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'throttled' }
  | { readonly kind: 'offline' };

/** 改密碼的結果。`signed-out` 是登入已失效（401），要重新登入。 */
export type PasswordOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'too-short' }
  | { readonly kind: 'reused' }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'throttled' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'offline' };

/** `fetch` 是參數而不是物件的方法：瀏覽器的 `fetch` 以別的物件當 `this` 呼叫會拋 `Illegal invocation`。 */
async function post(fetch: Fetch, path: string, body: unknown): Promise<Response | undefined> {
  try {
    return await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch {
    return undefined;
  }
}

async function jsonOf(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
}

async function loginOutcome(response: Response | undefined): Promise<LoginOutcome> {
  if (response === undefined) return { kind: 'offline' };
  if (response.status === 429) return { kind: 'throttled' };
  if (!response.ok) return { kind: 'rejected' };
  const body = await jsonOf(response);
  if (typeof body !== 'object' || body === null) return { kind: 'rejected' };
  const must = (body as { readonly mustChangePassword?: unknown }).mustChangePassword;
  if (typeof must !== 'boolean') return { kind: 'rejected' };
  return { kind: 'ok', mustChangePassword: must };
}

/** 用帳號密碼登入（`auth/login`）。 */
export async function login(
  id: string,
  password: string,
  fetch: Fetch = globalThis.fetch,
): Promise<LoginOutcome> {
  return loginOutcome(await post(fetch, 'auth/login', { id, password }));
}

/** 用管理員發的重設符記登入（`auth/token-login`）。成功時 serve 一定要求改密碼。 */
export async function tokenLogin(
  id: string,
  token: string,
  fetch: Fetch = globalThis.fetch,
): Promise<LoginOutcome> {
  return loginOutcome(await post(fetch, 'auth/token-login', { id, token }));
}

/** 用登入的 cookie 認人，換成新密碼（`auth/password`）。 */
export async function changePassword(
  password: string,
  fetch: Fetch = globalThis.fetch,
): Promise<PasswordOutcome> {
  const response = await post(fetch, 'auth/password', { password });
  if (response === undefined) return { kind: 'offline' };
  if (response.ok) return { kind: 'ok' };
  if (response.status === 401) return { kind: 'signed-out' };
  if (response.status === 429) return { kind: 'throttled' };
  if (response.status === 400) {
    const body = await jsonOf(response);
    const error =
      typeof body === 'object' && body !== null
        ? (body as { readonly error?: unknown }).error
        : undefined;
    if (error === 'too_short') return { kind: 'too-short' };
    if (error === 'reused') return { kind: 'reused' };
  }
  return { kind: 'failed' };
}

/** 登出（`auth/logout`）。不回結果：成功或失敗呼叫端都要離開畫面。 */
export async function logout(fetch: Fetch = globalThis.fetch): Promise<void> {
  await post(fetch, 'auth/logout', {});
}
