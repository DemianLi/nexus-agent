import { describe, expect, it } from 'vitest';

import { stateOf } from '@/features/account-admin/status';

describe('清單一列的狀態', () => {
  it.each([
    [{ disabled: true, idle: true }, 'disabled'],
    [{ disabled: true, idle: false }, 'disabled'],
    [{ disabled: false, idle: true }, 'idle'],
    [{ disabled: false, idle: false }, 'active'],
  ] as const)('%o → %s：停用優先於閒置', (account, state) => {
    expect(stateOf(account)).toBe(state);
  });
});
