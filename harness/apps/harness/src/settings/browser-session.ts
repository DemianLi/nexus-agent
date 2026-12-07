/**
 * 瀏覽器 cookie 絕對有效期的**設定條目**（[#457](https://github.com/DemianLi/nexus-agent/issues/457)／
 * [#529](https://github.com/DemianLi/nexus-agent/issues/529)）。
 *
 * 形狀、載體與「關不掉」的理由**逐條同**
 * [`./thread-title.ts`](./thread-title.ts) 的檔頭，不在這裡重述一次。
 *
 * **目前沒有消費者**：瀏覽器只有帳號登入，有效期看 `account-session` 那一列（`accounts/login-sessions.ts`）；
 * 這一列只留著表上的位置與預設值 30 天，移除要連 `cordis.yml`、`cli.test.ts` 與會話格式夾具一起動，另做。
 *
 * @module
 */

import { z } from 'zod';

import type { NexusPlugin, PluginRegistry } from '@nexus/core';

/** 這一列在訊息裡叫什麼。 */
export const BROWSER_SESSION_PLUGIN_NAME = 'browser-session';

/** cookie 的絕對有效期（天）。 */
export const DEFAULT_BROWSER_SESSION_MAX_AGE_DAYS = 30;

/** 有效期（天），正整數；沒有消費者，見檔頭。 */
export const browserSessionConfigSchema = z.strictObject({
  /** 見 {@link DEFAULT_BROWSER_SESSION_MAX_AGE_DAYS}。 */
  maxAgeDays: z.number().int().positive().default(DEFAULT_BROWSER_SESSION_MAX_AGE_DAYS),
});

/** 驗過的設定。 */
export type BrowserSessionConfig = z.infer<typeof browserSessionConfigSchema>;

/** 只講設定的那一顆，見 `./thread-title.ts` 的檔頭。 */
export const browserSessionPlugin: NexusPlugin<BrowserSessionConfig> = {
  name: BROWSER_SESSION_PLUGIN_NAME,
  Config: browserSessionConfigSchema,
  apply: (_registry: PluginRegistry, _config: BrowserSessionConfig): void => {
    // 空的：組裝期沒有消費者。
  },
};

export default browserSessionPlugin;
