/**
 * 登入、改密碼、登入失效與登出畫面上的字。
 *
 * 登入失敗每種登入方式只有一句（{@link ACCOUNT_COPY.loginFailed}、{@link ACCOUNT_COPY.tokenFailed}）：帳號不在、密碼或符記錯、停用、鎖定，
 * serve 都回同一個 401，畫面也不能講得比它多，否則一試就知道哪個帳號存在、被鎖了沒有。429 是全站的速率限制，不是哪個帳號的狀態，
 * 所以另有一句。
 *
 * @module
 */

export const ACCOUNT_COPY = {
  loginTitle: '登入',
  tokenTitle: '用重設符記登入',
  tokenHint: '輸入管理員給你的重設符記，登入後要先換一組新密碼。',
  passwordTitle: '設定新密碼',
  passwordHint: '這個帳號要先換一組新密碼才能繼續。',
  expiredHint: '登入已失效，請重新登入。登入後回到原本的對話。',
  id: '帳號',
  password: '密碼',
  token: '重設符記',
  useToken: '改用重設符記登入',
  usePassword: '改用密碼登入',
  newPassword: '新密碼',
  confirmPassword: '再輸入一次新密碼',
  submitLogin: '登入',
  submitPassword: '改密碼並繼續',
  logout: '登出',
  missingId: '請輸入帳號。',
  missingPassword: '請輸入密碼。',
  missingToken: '請輸入重設符記。',
  missingNewPassword: '請輸入新密碼。',
  mismatch: '兩次輸入的新密碼不一樣。',
  loginFailed: '帳號或密碼不正確。',
  tokenFailed: '帳號或重設符記不正確，或符記已用過、已過期。',
  throttled: '嘗試太頻繁，請稍後再試。',
  offline: '連不上伺服器，請檢查網路後再試。',
  tooShort: '新密碼太短，請換一組長一點的。',
  reused: '不能沿用原本的密碼，請換一組新的。',
  passwordFailed: '密碼沒有改成，請稍後再試。',
  expired: '登入已失效，請重新登入。',
} as const;
