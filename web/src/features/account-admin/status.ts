/**
 * 清單一列的狀態字與時間。停用（管理員設的旗標）優先於閒置（太久沒登入，自動擋）：兩個都成立時，要先啟用才談得到閒置。
 *
 * @module
 */

import type { AccountSummary } from '@nexus/wire';

export type AccountState = 'disabled' | 'idle' | 'active';

export const STATE_LABEL: Readonly<Record<AccountState, string>> = {
  disabled: '已停用',
  idle: '閒置過久，登入不了',
  active: '啟用中',
};

export function stateOf(account: Pick<AccountSummary, 'disabled' | 'idle'>): AccountState {
  if (account.disabled) return 'disabled';
  return account.idle ? 'idle' : 'active';
}

const TIME = new Intl.DateTimeFormat('zh-TW', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function formatTime(at: number): string {
  return TIME.format(at);
}
