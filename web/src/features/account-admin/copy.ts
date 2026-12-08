/**
 * 帳號管理畫面上的字。
 *
 * @module
 */

import type { AccountRole } from '@nexus/wire';

import type { AdminFailure } from '@/features/account-admin/api';

export const ADMIN_COPY = {
  open: '帳號管理',
  title: '帳號管理',
  description: '列出全部帳號；只有歸你管的帳號有操作鈕。',
  list: '帳號清單',
  loading: '正在讀取帳號清單…',
  lastLogin: '最近登入',
  neverLoggedIn: '沒登入過',
  pendingToken: '有待用的重設符記',
  disable: '停用',
  enable: '啟用',
  resetToken: '發重設符記',
  create: '建立帳號',
  createTitle: '建立帳號',
  createHint: '建好的帳號第一次登入要先換密碼。',
  id: '帳號',
  role: '角色',
  password: '初始密碼',
  submitCreate: '建立',
  cancel: '取消',
  missingId: '請輸入帳號。',
  missingRole: '請選一個角色。',
  missingPassword: '請輸入初始密碼。',
  tokenTitle: '重設符記',
  tokenHint: '符記只顯示這一次，關掉之後就看不到了。請交給帳號的主人，用它登入後要先換密碼。',
  tokenLabel: '重設符記的值',
  copy: '複製',
  copied: '已複製',
  copyManually: '沒辦法自動複製，已選取符記，請按 Ctrl+C（Mac 是 ⌘C）。',
  done: '關閉',
  retry: '重試',
} as const;

export const ROLE_LABEL: Readonly<Record<AccountRole, string>> = {
  user: '一般使用者',
  'buyer-admin': '買方管理員',
  'developer-admin': '開發者管理員',
};

export const FAILURE_TEXT: Readonly<Record<AdminFailure, string>> = {
  'signed-out': '登入已失效，請重新登入。',
  forbidden: '你不能管理這個帳號。',
  'not-found': '找不到這個帳號，清單已重新讀取。',
  'invalid-id': '帳號格式不合規則，請換一個。',
  exists: '已經有這個帳號了。',
  'too-short': '初始密碼太短，請換一組長一點的。',
  throttled: '操作太頻繁，請稍後再試。',
  offline: '連不上伺服器，請檢查網路後再試。',
  failed: '沒有做成，請稍後再試。',
};
