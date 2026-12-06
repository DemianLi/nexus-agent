import { accountPolicyConfigSchema } from '../settings/account-policy.js';
import type { AccountPolicyConfig } from '../settings/account-policy.js';

export const TEST_SCRYPT_COST = 1024;

export function testPolicy(overrides: Partial<AccountPolicyConfig> = {}): AccountPolicyConfig {
  return accountPolicyConfigSchema.parse({ scryptCost: TEST_SCRYPT_COST, ...overrides });
}

export function fakeClock(start = 1_700_000_000_000) {
  let current = start;
  return {
    now: (): number => current,
    advance: (ms: number): void => {
      current += ms;
    },
  };
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
