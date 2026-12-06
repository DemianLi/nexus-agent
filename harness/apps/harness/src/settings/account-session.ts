/**
 * 帳號登入會話的**設定條目**：閒置逾時、登入最長時間、登入端點的速率限制。
 * 執行在 `../accounts/login-sessions.ts` 與 `../accounts/login-rate-limit.ts`。
 *
 * 形狀、載體與「關不掉」的理由同 `./browser-session.ts`：這一顆不裝功能，只講設定，`apply` 是空的；值在起動期解一次、往下傳一份。
 * 預設值是可逆的預設，數值待 operator 核：閒置 30 分鐘、登入最長 12 小時、全站每 60 秒最多 60 次登入嘗試。
 *
 * 速率限制是**全站一個桶**，不是每個來源位址一個：走 unix socket 或反向代理時看不到可靠的來源位址。
 * 單一帳號的連續失敗另有鎖定（`./account-policy.ts`）。
 *
 * @module
 */

import { z } from 'zod';

import type { NexusPlugin, PluginRegistry } from '@nexus/core';

/** 這一列在訊息裡叫什麼。 */
export const ACCOUNT_SESSION_PLUGIN_NAME = 'account-session';

export const DEFAULT_IDLE_TIMEOUT_MINUTES = 30;
export const DEFAULT_MAX_SESSION_HOURS = 12;
export const DEFAULT_LOGIN_ATTEMPTS_PER_WINDOW = 60;
export const DEFAULT_LOGIN_WINDOW_SECONDS = 60;

const positiveInt = z.number().int().min(1);

/**
 * - `idleTimeoutMinutes`：這麼久沒有任何請求，這次登入就失效。
 * - `maxSessionHours`：登入滿這麼久就失效，不管中間有沒有活動。
 * - `loginAttemptsPerWindow`、`loginWindowSeconds`：登入與符記登入端點，每個時間窗最多收這麼多次嘗試，超過就拒。
 */
export const accountSessionConfigSchema = z.strictObject({
  idleTimeoutMinutes: positiveInt.default(DEFAULT_IDLE_TIMEOUT_MINUTES),
  maxSessionHours: positiveInt.default(DEFAULT_MAX_SESSION_HOURS),
  loginAttemptsPerWindow: positiveInt.default(DEFAULT_LOGIN_ATTEMPTS_PER_WINDOW),
  loginWindowSeconds: positiveInt.default(DEFAULT_LOGIN_WINDOW_SECONDS),
});

/** 驗過的設定。 */
export type AccountSessionConfig = z.infer<typeof accountSessionConfigSchema>;

/** 只講設定的那一顆，見檔頭。 */
export const accountSessionPlugin: NexusPlugin<AccountSessionConfig> = {
  name: ACCOUNT_SESSION_PLUGIN_NAME,
  Config: accountSessionConfigSchema,
  apply: (_registry: PluginRegistry, _config: AccountSessionConfig): void => {
    // 空的：組裝期沒有消費者。
  },
};

export default accountSessionPlugin;
