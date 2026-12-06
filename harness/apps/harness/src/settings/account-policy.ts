/**
 * 帳號與密碼規則的**設定條目**（[#3750](https://github.com/DemianLi/nexus-agent/issues/3750)，#1428 第一段的 A 卡）。
 * 規則的執行在 `../accounts/`：密碼雜湊與規則在 `password.ts`，帳號檔與登入、鎖定、重設符記在 `account-store.ts`。
 *
 * 每一個數字都從這一格讀，`accounts/` 裡沒有寫死的規則值。預設值照 ADR 0004（附表十的數值待逐字核對，#1428〈Fog〉）：
 * 最短 12 碼、不可與前 3 次相同、連續失敗 5 次鎖 15 分鐘、密碼不強制更換。
 * ADR 沒給數字的兩格是可逆的預設：重設符記 24 小時、閒置 90 天停用。
 *
 * **這一顆不裝功能，只講設定**，`apply` 是空的，同 `thread-search`。這張卡不接 serve，所以 `cordis.yml` 也還沒有這一列；
 * 接路由的卡掛上它、再把值交給 `AccountStore`。
 *
 * @module
 */

import { z } from 'zod';

import type { NexusPlugin, PluginRegistry } from '@nexus/core';

/** 這一列在訊息裡叫什麼。 */
export const ACCOUNT_POLICY_PLUGIN_NAME = 'account-policy';

export const DEFAULT_MIN_PASSWORD_LENGTH = 12;
export const DEFAULT_PASSWORD_HISTORY_DEPTH = 3;
export const DEFAULT_LOCKOUT_THRESHOLD = 5;
export const DEFAULT_LOCKOUT_MINUTES = 15;
export const DEFAULT_RESET_TOKEN_TTL_HOURS = 24;
export const DEFAULT_IDLE_DISABLE_DAYS = 90;
export const DEFAULT_SCRYPT_COST = 16384;

const positiveInt = z.number().int().min(1);

/**
 * `strictObject`：多寫一個欄位是打錯字，同其他幾列。
 *
 * - `passwordHistoryDepth`：新密碼不可與最近這幾次（含目前這一次）相同，帳號檔也只留這麼多份雜湊。
 * - `passwordMaxAgeDays`：`null` 是不強制更換；有值時，超過這麼多天沒改，登入成功後要先改密碼。
 * - `scryptCost`：新雜湊用的 scrypt `N`，2 的次方；舊雜湊把自己的參數存在字串裡，換這一格不會讓舊密碼失效。
 */
export const accountPolicyConfigSchema = z.strictObject({
  minPasswordLength: positiveInt.default(DEFAULT_MIN_PASSWORD_LENGTH),
  passwordHistoryDepth: positiveInt.default(DEFAULT_PASSWORD_HISTORY_DEPTH),
  passwordMaxAgeDays: positiveInt.nullable().default(null),
  lockoutThreshold: positiveInt.default(DEFAULT_LOCKOUT_THRESHOLD),
  lockoutMinutes: positiveInt.default(DEFAULT_LOCKOUT_MINUTES),
  resetTokenTtlHours: positiveInt.default(DEFAULT_RESET_TOKEN_TTL_HOURS),
  idleDisableDays: positiveInt.default(DEFAULT_IDLE_DISABLE_DAYS),
  scryptCost: z
    .number()
    .int()
    .min(1024)
    .refine((cost) => (cost & (cost - 1)) === 0, { message: '`scryptCost` 要是 2 的次方' })
    .default(DEFAULT_SCRYPT_COST),
});

/** 驗過的設定。 */
export type AccountPolicyConfig = z.infer<typeof accountPolicyConfigSchema>;

/** 只講設定的那一顆，見檔頭。 */
export const accountPolicyPlugin: NexusPlugin<AccountPolicyConfig> = {
  name: ACCOUNT_POLICY_PLUGIN_NAME,
  Config: accountPolicyConfigSchema,
  apply: (_registry: PluginRegistry, _config: AccountPolicyConfig): void => {
    // 空的：組裝期沒有消費者。
  },
};

export default accountPolicyPlugin;
