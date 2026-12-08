/**
 * 帳號管理的路徑與請求、回應型別。server 在前台回答（`harness` 的 `accounts/account-routes.ts`），web 只透過這裡拿。
 *
 * - **路徑在 `/auth/` 底下、不在 `/threads/` 底下**：帳號簿只在前台；per-thread 下 `/threads/` 會轉給對話行程，那裡沒有帳號簿。
 * - **誰能動誰**：買方管理員管一般使用者，開發者管理員管兩種管理員帳號；沒有改角色的路由，也不能對自己停用、啟用或發符記。
 * - **重設符記的值只在發它的那一次回應裡**：清單只看得到「有沒有待用的符記」。
 *
 * @module
 */

/** 一般使用者、買方管理員、開發者管理員。 */
export const ACCOUNT_ROLES = ['user', 'buyer-admin', 'developer-admin'] as const;

export type AccountRole = (typeof ACCOUNT_ROLES)[number];

/** 改自己的密碼（`POST`，本文 `{ "password" }`）。登入後被要求先改密碼的那一段也走它。 */
export const ACCOUNT_PASSWORD_PATH = '/auth/password';

/** 列出帳號（`GET`，要帶 `content-type: application/json`）與建立帳號（`POST`）。 */
export const ACCOUNTS_PATH = '/auth/accounts';

/** 對一個帳號做的事，都是 `POST`、本文是空物件。 */
export const ACCOUNT_ACTIONS = ['disable', 'enable', 'reset-token'] as const;

export type AccountAction = (typeof ACCOUNT_ACTIONS)[number];

export function accountActionPath(id: string, action: AccountAction): string {
  return `${ACCOUNTS_PATH}/${encodeURIComponent(id)}/${action}`;
}

/** {@link accountActionPath} 的反向：不是這個形狀回 `undefined`。 */
export function parseAccountActionPath(
  pathname: string,
): { readonly id: string; readonly action: AccountAction } | undefined {
  if (!pathname.startsWith(`${ACCOUNTS_PATH}/`)) return undefined;
  const segments = pathname.slice(ACCOUNTS_PATH.length + 1).split('/');
  if (segments.length !== 2 || segments[0] === '') return undefined;
  const action = segments[1] as AccountAction;
  if (!ACCOUNT_ACTIONS.includes(action)) return undefined;
  try {
    return { id: decodeURIComponent(segments[0] as string), action };
  } catch {
    return undefined;
  }
}

/** 清單裡的一個帳號。時間是毫秒時間戳。 */
export interface AccountSummary {
  readonly id: string;
  readonly role: AccountRole;
  /** 管理員停用的。 */
  readonly disabled: boolean;
  /** 最後登入（沒登入過就是建立時間）距今超過閒置天數，登入不了；跟 `disabled` 是兩回事。 */
  readonly idle: boolean;
  readonly lastLoginAt: number | null;
  readonly createdAt: number;
  /** 有沒用掉、也還沒過期的重設符記。值不在清單裡。 */
  readonly hasPendingResetToken: boolean;
}

/** 清單裡的一列：帳號加上看清單的人能不能動它。 */
export interface AccountListEntry extends AccountSummary {
  /** 能停用、啟用、發重設符記。自己那一列是 `false`。 */
  readonly canManage: boolean;
}

/** 管理員看得到全部帳號。 */
export interface AccountListResponse {
  readonly accounts: readonly AccountListEntry[];
  /** 看清單的人能建哪些角色的帳號，跟動得了哪些帳號同一條規則。 */
  readonly creatableRoles: readonly AccountRole[];
}

/** 建立帳號。帳號建好之後第一次登入要先改密碼。 */
export interface CreateAccountRequest {
  readonly id: string;
  readonly role: AccountRole;
  readonly password: string;
}

/** 發重設符記的回應：`token` 只在這一次拿得到。 */
export interface ResetTokenResponse {
  readonly token: string;
  readonly expiresAt: number;
}

export interface AccountOkResponse {
  readonly ok: true;
}

/**
 * 錯誤回應的 `error`：
 *
 * - `bad_request`：本文不合（多了欄位也算，例如想順便改角色）。
 * - `forbidden`（403）：沒有這個帳號、這個角色不能動它，或是對自己；三種回同一份，分不出帳號在不在。
 * - `not_found`（404）：確認過能動之後、改動之前帳號不見了。
 * - `invalid_id`、`exists`、`too_short`、`reused`：建立帳號時帳號或密碼不合規則。
 */
export type AccountAdminError =
  'bad_request' | 'forbidden' | 'not_found' | 'invalid_id' | 'exists' | 'too_short' | 'reused';

export interface AccountErrorResponse {
  readonly error: AccountAdminError;
}
