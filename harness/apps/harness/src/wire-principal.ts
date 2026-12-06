/**
 * wire 請求是誰發的。身分只由 serve 驗過簽章的 cookie、
 * 或對話行程的 socket 決定；請求不能自報身分，本文與其他標頭都沒有指定身分的欄位。
 *
 * - `owner`：serve 的擁有者。獨立頁面的會話 cookie（`browser-auth.ts`）與對話行程的 socket（`peer-socket-auth.ts`）都是它，
 *   看得到全部。
 * - `account`：帳號密碼登入換到的會話（`accounts/login-sessions.ts`）。**過渡期（C、F 之前）在對話類路由上的權限跟 `owner` 一樣，看得到全部對話**；
 *   角色分路由是 C、對話隔離是 F。對話行程的 socket 不是它：沒有標頭仍是 `owner`（內部身分），不是任何一種使用者角色。
 * - `embed`：嵌入方替一位使用者換到的會話（`embed/session.ts`），**只放行 `/embed/` 底下的路徑**，
 *   其餘一律當作沒認證：wire 路由由 `wire-handler.ts` 的 `admit` 判，獨立頁面的靜態檔只認 `browser-auth.ts` 那顆。
 *
 * @module
 */

import type { AccountRole } from './accounts/account-file.js';
import { withoutEmbedPrefix } from './embed/profile.js';

/** serve 的擁有者。 */
export interface OwnerPrincipal {
  readonly kind: 'owner';
}

/** 嵌入方替一位使用者換到的會話。 */
export interface EmbedPrincipal {
  readonly kind: 'embed';
  /** 換票的嵌入方 id。 */
  readonly embedder: string;
  /** 對方帳號。 */
  readonly subject: string;
  /** 對應到的 nexus 使用者代號。 */
  readonly userId: string;
  /** 對方登入 session id 的 sha256 hex。 */
  readonly sessionIdSha256: string;
}

/** 帳號密碼登入換到的會話。 */
export interface AccountPrincipal {
  readonly kind: 'account';
  /** 帳號 id。 */
  readonly accountId: string;
  /** 帳號簿上現在的角色。 */
  readonly role: AccountRole;
  /** 這一次登入的 id。 */
  readonly loginId: string;
}

export type WirePrincipal = OwnerPrincipal | AccountPrincipal | EmbedPrincipal;

export const OWNER_PRINCIPAL: OwnerPrincipal = Object.freeze({ kind: 'owner' });

/**
 * 這個身分可不可以打這條路徑。
 *
 * @param pathname - 請求的 pathname（不帶 query）。
 */
export function principalMayReach(principal: WirePrincipal, pathname: string): boolean {
  return principal.kind !== 'embed' || withoutEmbedPrefix(pathname) !== undefined;
}
