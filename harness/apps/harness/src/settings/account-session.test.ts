/**
 * 帳號登入會話設定：預設值與嚴格欄位。
 */

import { describe, expect, it } from 'vitest';

import { accountSessionConfigSchema, accountSessionPlugin } from './account-session.js';

describe('account-session 設定', () => {
  it('不填就是可逆的預設：閒置 30 分、最長 12 小時、每 60 秒 60 次嘗試', () => {
    expect(accountSessionConfigSchema.parse({})).toEqual({
      idleTimeoutMinutes: 30,
      maxSessionHours: 12,
      loginAttemptsPerWindow: 60,
      loginWindowSeconds: 60,
    });
  });

  it('多寫的欄位、非正整數都拒', () => {
    expect(() => accountSessionConfigSchema.parse({ idleTimeout: 30 })).toThrow();
    expect(() => accountSessionConfigSchema.parse({ idleTimeoutMinutes: 0 })).toThrow();
    expect(() => accountSessionConfigSchema.parse({ maxSessionHours: 1.5 })).toThrow();
    expect(() => accountSessionConfigSchema.parse({ loginWindowSeconds: -1 })).toThrow();
  });

  it('插件只講設定', () => {
    expect(accountSessionPlugin.name).toBe('account-session');
  });
});
