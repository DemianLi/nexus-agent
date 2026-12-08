import { ACCOUNTS_PATH, accountActionPath } from '@nexus/wire';
import type {
  AccountAction,
  AccountListEntry,
  AccountRole,
  CreateAccountRequest,
} from '@nexus/wire';

export type Fetch = typeof globalThis.fetch;

export type AdminFailure =
  | 'signed-out'
  | 'forbidden'
  | 'not-found'
  | 'invalid-id'
  | 'exists'
  | 'too-short'
  | 'throttled'
  | 'offline'
  | 'failed';

export interface AccountList {
  readonly accounts: readonly AccountListEntry[];
  readonly creatableRoles: readonly AccountRole[];
}

export type Result<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'failed'; readonly failure: AdminFailure };

const ERROR_FAILURE: Readonly<Record<string, AdminFailure>> = {
  forbidden: 'forbidden',
  not_found: 'not-found',
  invalid_id: 'invalid-id',
  exists: 'exists',
  too_short: 'too-short',
};

const STATUS_FAILURE: Readonly<Record<number, AdminFailure>> = {
  401: 'signed-out',
  403: 'forbidden',
  429: 'throttled',
};

const relative = (path: string): string => path.replace(/^\//u, '');

async function send(
  fetch: Fetch,
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
): Promise<Response | undefined> {
  try {
    return await fetch(relative(path), {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

async function failureOf(response: Response | undefined): Promise<AdminFailure> {
  if (response === undefined) return 'offline';
  const body = (await jsonOf(response)) as { readonly error?: unknown } | undefined;
  const byError = typeof body?.error === 'string' ? ERROR_FAILURE[body.error] : undefined;
  return byError ?? STATUS_FAILURE[response.status] ?? 'failed';
}

async function call<T>(
  fetch: Fetch,
  path: string,
  method: 'GET' | 'POST',
  body: unknown,
  read: (body: unknown) => T | undefined,
): Promise<Result<T>> {
  const response = await send(fetch, path, method, body);
  if (response?.ok !== true) return { kind: 'failed', failure: await failureOf(response) };
  const value = read(await jsonOf(response));
  return value === undefined ? { kind: 'failed', failure: 'failed' } : { kind: 'ok', value };
}

function readList(body: unknown): AccountList | undefined {
  const list = body as Partial<AccountList> | undefined;
  return Array.isArray(list?.accounts) && Array.isArray(list.creatableRoles)
    ? { accounts: list.accounts, creatableRoles: list.creatableRoles }
    : undefined;
}

function readToken(body: unknown): IssuedToken | undefined {
  const issued = body as Partial<IssuedToken> | undefined;
  return typeof issued?.token === 'string' && typeof issued.expiresAt === 'number'
    ? { token: issued.token, expiresAt: issued.expiresAt }
    : undefined;
}

const readOk = (): true => true;

export interface IssuedToken {
  readonly token: string;
  readonly expiresAt: number;
}

export function listAccounts(fetch: Fetch = globalThis.fetch): Promise<Result<AccountList>> {
  return call(fetch, ACCOUNTS_PATH, 'GET', undefined, readList);
}

export function createAccount(
  request: CreateAccountRequest,
  fetch: Fetch = globalThis.fetch,
): Promise<Result<true>> {
  return call(fetch, ACCOUNTS_PATH, 'POST', request, readOk);
}

export function setDisabled(
  id: string,
  disabled: boolean,
  fetch: Fetch = globalThis.fetch,
): Promise<Result<true>> {
  const action: AccountAction = disabled ? 'disable' : 'enable';
  return call(fetch, accountActionPath(id, action), 'POST', {}, readOk);
}

export function issueResetToken(
  id: string,
  fetch: Fetch = globalThis.fetch,
): Promise<Result<IssuedToken>> {
  return call(fetch, accountActionPath(id, 'reset-token'), 'POST', {}, readToken);
}
