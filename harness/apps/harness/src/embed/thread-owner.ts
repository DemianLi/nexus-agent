/**
 * thread 的擁有者：嵌入身分與帳號都只打得開自己開的 thread。
 *
 * - **帳號開的**（#3755）：header 只記 `owner`（帳號 id），不記 `embedOrigin`、不記 `profile`。帳號只打得開自己的；沒記擁有者的舊 thread
 *   （帳號上線前）只有開發者管理員打得開；開發者管理員也打不開別人的。嵌入版開的 thread 帳號一律打不開，帳號開的嵌入身分也打不開。
 *   主機擁有者（獨立頁面的 cookie、對話行程的 socket）仍然全開。
 *
 * - **誰開就歸誰**：嵌入身分開的新 thread，header 記下 `owner` 與 `embedOrigin`（`session-store.ts`）。
 *   主機擁有者從嵌入路徑開的不記，那種 thread 沒有擁有者。
 * - **怎麼比**：使用者代號與嵌入方都要對上；對應表允許兩個嵌入方對到同一個使用者代號，
 *   從不同嵌入方進來看到的歷史是分開的。
 * - **主機擁有者**打得開任何一條；**沒有擁有者的**嵌入身分一律打不開。
 *
 * @module
 */

import type { SessionStore, StoredSessionHeader } from '@nexus/core';
import type { AccountRole } from '@nexus/wire';

import { listVisibleThreads } from '../session-list.js';
import type { AccountPrincipal, WirePrincipal } from '../wire-principal.js';
import type { ThreadProfile } from './profile.js';

/** 一條嵌入版 thread 的擁有者，兩格 header（`owner`、`embedOrigin`）攤平。 */
export interface EmbedThreadOwner {
  readonly kind?: undefined;
  readonly userId: string;
  readonly embedder: string;
  /** 開它的那一次登入；只拿來找「這一次登入最新的那一條」，不參與能不能開。 */
  readonly loginSessionSha256: string;
}

/** 一條帳號開的 thread 的擁有者：header 只有 `owner`（帳號 id），沒有 `embedOrigin`、沒有 `profile`。 */
export interface AccountThreadOwner {
  readonly kind: 'account';
  /** 帳號 id（`AccountPrincipal.accountId`）。 */
  readonly userId: string;
}

/** header 記的擁有者：嵌入身分開的，或帳號開的；都沒記是 `undefined`（帳號上線前的舊 thread、主機擁有者開的）。 */
export type ThreadOwner = EmbedThreadOwner | AccountThreadOwner;

/** 這個身分開新 thread 時要記的擁有者；主機擁有者回 `undefined`。 */
export function ownerToRecord(principal: WirePrincipal): ThreadOwner | undefined {
  if (principal.kind === 'embed') {
    return {
      userId: principal.userId,
      embedder: principal.embedder,
      loginSessionSha256: principal.sessionIdSha256,
    };
  }
  return principal.kind === 'account'
    ? { kind: 'account', userId: principal.accountId }
    : undefined;
}

/** header 記的擁有者；沒記回 `undefined`。 */
export function ownerOfHeader(header: StoredSessionHeader): ThreadOwner | undefined {
  if (header.owner === undefined) return undefined;
  return header.embedOrigin === undefined
    ? { kind: 'account', userId: header.owner.userId }
    : {
        userId: header.owner.userId,
        embedder: header.embedOrigin.embedder,
        loginSessionSha256: header.embedOrigin.loginSessionSha256,
      };
}

/** 寫進 header 的格（`attachSessionPersistence` 的 `rootOwner`）：嵌入的兩格，帳號的只有 `owner`。 */
export function headerFieldsOf(owner: ThreadOwner): {
  readonly owner: { readonly userId: string };
  readonly embedOrigin?: { readonly embedder: string; readonly loginSessionSha256: string };
} {
  return owner.kind === 'account'
    ? { owner: { userId: owner.userId } }
    : {
        owner: { userId: owner.userId },
        embedOrigin: { embedder: owner.embedder, loginSessionSha256: owner.loginSessionSha256 },
      };
}

/**
 * 嵌入路由上打不打得開一條 thread：嵌入身分只開同一個嵌入方、同一個使用者代號的；主機擁有者全開；
 * 帳號只開沒有擁有者的（主機從嵌入路由開的那種，歸開發者管理員，同沒有擁有者的舊 thread），嵌入身分開的帳號一律打不開。
 */
export function mayOpenEmbedThread(
  principal: WirePrincipal,
  owner: ThreadOwner | undefined,
): boolean {
  if (principal.kind === 'owner') return true;
  if (principal.kind === 'account') {
    return owner === undefined && principal.role === 'developer-admin';
  }
  return (
    owner !== undefined &&
    owner.kind === undefined &&
    owner.userId === principal.userId &&
    owner.embedder === principal.embedder
  );
}

/**
 * 帳號打不打得開一條 thread（對話按人隔離，#3755）：
 *
 * - 記了帳號擁有者的：只有那個帳號；開發者管理員也不例外。
 * - 記了嵌入身分當擁有者的：一律不開。
 * - 沒記擁有者的舊 thread（帳號上線前、主機開的）：只有開發者管理員。
 */
export function mayAccountOpenThread(
  principal: AccountPrincipal,
  access: { readonly profile: ThreadProfile; readonly owner?: ThreadOwner | undefined },
): boolean {
  const { owner } = access;
  if (owner === undefined) return principal.role === 'developer-admin';
  return owner.kind === 'account' && owner.userId === principal.accountId;
}

/**
 * 帳號能不能下載這條 thread 的會話日誌（`GET /threads/:id/log`）。跟打不打得開是兩件事：下載看的是開它的人是誰，不看是不是自己的。
 *
 * - 開發者管理員：全部，含嵌入身分開的與沒記擁有者的。
 * - 買方管理員：只有一般使用者帳號開的（`ownerRole` 是 `user`）；管理員開的、嵌入的、沒擁有者的、帳號簿裡查不到的都不行。
 * - 一般使用者：一律不行，自己的也不行。
 *
 * @param ownerRole - 擁有者帳號現在在帳號簿上的角色；擁有者不是帳號、或查不到時 `undefined`。
 */
export function mayAccountDownloadLog(
  principal: AccountPrincipal,
  owner: ThreadOwner | undefined,
  ownerRole: AccountRole | undefined,
): boolean {
  if (principal.role === 'developer-admin') return true;
  if (principal.role !== 'buyer-admin') return false;
  return owner?.kind === 'account' && ownerRole === 'user';
}

/**
 * `@` 引用的會話哪些讀得：引用把另一條會話的內容帶進這一條的提示，所以跟打不打得開同一個界線。
 *
 * - 這條 thread 是帳號開的：只讀同一個帳號開的，其餘一律當不存在。
 * - 其餘（沒有擁有者的舊 thread、嵌入的、主機擁有者開的）：不讀帳號開的，別的照舊。主機擁有者與開發者管理員在沒有擁有者的 thread 上
 *   讀不到帳號開的對話；要讀帳號的對話，開一條自己的 thread 也讀不到別人的；管理員讀別人的對話走唯讀檢視（`../conversation-search/`）。
 */
export function referenceVisibleTo(
  owner: ThreadOwner | undefined,
): (header: StoredSessionHeader) => boolean {
  if (owner?.kind === 'account') {
    return (header) => {
      const recorded = ownerOfHeader(header);
      return (
        header.profile !== 'embed' &&
        recorded?.kind === 'account' &&
        recorded.userId === owner.userId
      );
    };
  }
  return (header) => ownerOfHeader(header)?.kind !== 'account';
}

/**
 * 這一次登入最新開的那一條：落盤的 thread 裡，列表列得出來（`session-list.ts` 的 `isListedThread`）、擁有者與嵌入方對上、
 * 而且是同一次登入開的，取 `createdAt` 最晚的；同一毫秒取 id 大的，結果才固定。
 *
 * @returns thread id；這一次登入還沒開過（或開了還沒落盤）回 `undefined`。
 * @throws 存放處讀不到。
 */
export async function latestThreadOfLogin(
  store: SessionStore,
  cwd: string,
  owner: EmbedThreadOwner,
): Promise<string | undefined> {
  const { items } = await listVisibleThreads(store, cwd);
  let latest: StoredSessionHeader | undefined;
  for (const { header } of items) {
    const recorded = ownerOfHeader(header);
    if (
      recorded === undefined ||
      recorded.kind !== undefined ||
      recorded.userId !== owner.userId ||
      recorded.embedder !== owner.embedder ||
      recorded.loginSessionSha256 !== owner.loginSessionSha256
    ) {
      continue;
    }
    if (
      latest === undefined ||
      header.createdAt > latest.createdAt ||
      (header.createdAt === latest.createdAt && header.id > latest.id)
    ) {
      latest = header;
    }
  }
  return latest?.id;
}
