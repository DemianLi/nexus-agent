/**
 * 登入失效導回登入頁、登入後回到原處，這中間要交給下一頁的東西。都放在這個分頁的 `sessionStorage`：關掉分頁就沒了，
 * 別的分頁看不到。
 *
 * - **目前的帳號**：登入成功時記下是誰（serve 沒有「我是誰」的端點，登入表單打的帳號就是依據）。
 * - **失效的暫存**：對話中途登入失效的當下，把打到一半的字、在哪一則對話、當時是哪個帳號存起來。附件不留。
 * - **剛登入的標記**：登入頁走完時留給對話頁。同一個帳號登回來才帶著草稿；換了別的帳號，暫存直接丟掉，並標上「換了人」，對話頁據此忘掉上一個人
 *   記著的那一則對話（它是別人的，不該接回來）。
 *
 * 讀不到、寫不進（無痕模式、被擋）都只是記不住，不讓畫面壞掉。
 *
 * @module
 */

import { sessionStore } from '@/shared/lib/safe-storage';

const ACCOUNT_KEY = 'nexus.account.current';
const EXPIRED_KEY = 'nexus.account.expired';
const ARRIVED_KEY = 'nexus.account.arrived';

interface Expired {
  readonly account: string | null;
  readonly threadId: string;
  readonly draft: string;
}

/** 登入頁交給對話頁的：焦點要落在輸入框；同一個帳號登回來時，另帶那一則對話的草稿；換了人就帶 `accountChanged`。 */
export interface Arrival {
  readonly accountChanged?: true;
  readonly restore?: { readonly threadId: string; readonly draft: string };
}

function read(key: string): unknown {
  try {
    const raw = sessionStore()?.getItem(key);
    return raw === null || raw === undefined ? undefined : (JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

function write(key: string, value: unknown): void {
  try {
    sessionStore()?.setItem(key, JSON.stringify(value));
  } catch {
    // 記不住就記不住。
  }
}

function drop(key: string): void {
  try {
    sessionStore()?.removeItem(key);
  } catch {
    // 同上。
  }
}

function currentAccount(): string | null {
  const value = read(ACCOUNT_KEY);
  return typeof value === 'string' ? value : null;
}

function readExpired(): Expired | undefined {
  const value = read(EXPIRED_KEY);
  if (typeof value !== 'object' || value === null) return undefined;
  const { account, threadId, draft } = value as Record<string, unknown>;
  if (typeof threadId !== 'string' || typeof draft !== 'string') return undefined;
  return { account: typeof account === 'string' ? account : null, threadId, draft };
}

/** 登入失效的當下呼叫：存下打到一半的字與在哪一則對話，標上目前的帳號（不知道是誰就是 `null`，登回來一律不放回）。 */
export function stashExpired(entry: { readonly threadId: string; readonly draft: string }): void {
  write(EXPIRED_KEY, { account: currentAccount(), ...entry } satisfies Expired);
}

/** 登入頁掛上時問：是不是因為登入失效被導回來的（要多說一句）。不動暫存。 */
export function wasExpired(): boolean {
  return readExpired() !== undefined;
}

/**
 * 登入走完（含改密碼）時呼叫：決定暫存的去留，留一個標記給對話頁。
 *
 * 同一個帳號登回來：暫存裡有字就帶回去。換了別的帳號（上一個人是誰看目前的帳號，其次看暫存上的標記）：暫存丟掉，
 * 標上 `accountChanged`。
 */
export function completeSignIn(account: string): void {
  const expired = readExpired();
  const previous = currentAccount() ?? expired?.account ?? null;
  drop(EXPIRED_KEY);
  write(ACCOUNT_KEY, account);
  const changed = previous !== null && previous !== account;
  const restore =
    expired !== undefined && expired.account === account && expired.draft !== ''
      ? { threadId: expired.threadId, draft: expired.draft }
      : undefined;
  write(ARRIVED_KEY, {
    ...(changed ? { accountChanged: true } : {}),
    ...(restore === undefined ? {} : { restore }),
  } satisfies Arrival);
}

/**
 * 對話頁掛上時讀：剛登入完就有，沒有就是一般的載入。**只讀不刪**（StrictMode 會把 effect 跑兩次），
 * 讀完再叫 {@link clearArrival}。
 */
export function peekArrival(): Arrival | undefined {
  const value = read(ARRIVED_KEY);
  if (typeof value !== 'object' || value === null) return undefined;
  const { accountChanged, restore } = value as Record<string, unknown>;
  const changed = accountChanged === true ? ({ accountChanged: true } as const) : {};
  if (typeof restore === 'object' && restore !== null) {
    const { threadId, draft } = restore as Record<string, unknown>;
    if (typeof threadId === 'string' && typeof draft === 'string') {
      return { ...changed, restore: { threadId, draft } };
    }
  }
  return changed;
}

export function clearArrival(): void {
  drop(ARRIVED_KEY);
}
