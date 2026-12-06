import { z } from 'zod';

import type { NexusPlugin, PluginRegistry } from '@nexus/core';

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

export type AccountSessionConfig = z.infer<typeof accountSessionConfigSchema>;

export const accountSessionPlugin: NexusPlugin<AccountSessionConfig> = {
  name: ACCOUNT_SESSION_PLUGIN_NAME,
  Config: accountSessionConfigSchema,
  apply: (_registry: PluginRegistry, _config: AccountSessionConfig): void => {},
};

export default accountSessionPlugin;
