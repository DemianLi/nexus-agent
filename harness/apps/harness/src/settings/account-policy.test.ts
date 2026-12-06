/**
 * 帳號規則設定：預設值、嚴格欄位、`scryptCost` 的限制。
 */

import { describe, expect, it } from 'vitest';

import { accountPolicyConfigSchema, accountPolicyPlugin } from './account-policy.js';

describe('account-policy 設定', () => {
  it('不填就是 ADR 的預設與兩個可逆的預設', () => {
    expect(accountPolicyConfigSchema.parse({})).toEqual({
      minPasswordLength: 12,
      passwordHistoryDepth: 3,
      passwordMaxAgeDays: null,
      lockoutThreshold: 5,
      lockoutMinutes: 15,
      resetTokenTtlHours: 24,
      idleDisableDays: 90,
      scryptCost: 16384,
    });
  });

  it('多寫的欄位、非正整數、不是 2 的次方的 scryptCost 都拒', () => {
    expect(() => accountPolicyConfigSchema.parse({ minimumPasswordLength: 8 })).toThrow();
    expect(() => accountPolicyConfigSchema.parse({ lockoutThreshold: 0 })).toThrow();
    expect(() => accountPolicyConfigSchema.parse({ lockoutMinutes: 1.5 })).toThrow();
    expect(() => accountPolicyConfigSchema.parse({ scryptCost: 3000 })).toThrow(/2 的次方/u);
    expect(() => accountPolicyConfigSchema.parse({ scryptCost: 512 })).toThrow();
  });

  it('密碼效期可以設成天數，null 是不強制', () => {
    expect(accountPolicyConfigSchema.parse({ passwordMaxAgeDays: 90 }).passwordMaxAgeDays).toBe(90);
    expect(accountPolicyConfigSchema.parse({ passwordMaxAgeDays: null }).passwordMaxAgeDays).toBe(
      null,
    );
  });

  it('插件只講設定', () => {
    expect(accountPolicyPlugin.name).toBe('account-policy');
  });
});
