/**
 * 登入、改密碼、重新登入與登出畫面上的字。
 *
 * 登入失敗只有一句（{@link ACCOUNT_COPY.loginFailed}、{@link ACCOUNT_COPY.tokenLoginFailed}）：帳號不在、密碼錯、停用、鎖定，
 * serve 都回同一個 401，畫面也不能講得比它多，否則一試就知道哪個帳號存在、被鎖了沒有。429 是全站的速率限制，不是哪個帳號的狀態，
 * 所以另有一句。
 *
 * @module
 */

export const ACCOUNT_COPY = {
  loginTitle: '登入',
  passwordTitle: '設定新密碼',
  passwordHint: '這個帳號要先換一組新密碼才能繼續。',
  reloginTitle: '重新登入',
  reloginHint: '登入已失效。重新登入後回到原本的對話，打到一半的字會留著。',
  id: '帳號',
  password: '密碼',
  token: '重設符記',
  newPassword: '新密碼',
  confirmPassword: '再輸入一次新密碼',
  submitLogin: '登入',
  submitPassword: '改密碼並繼續',
  useToken: '改用重設符記登入',
  usePassword: '改用密碼登入',
  logout: '登出',
  missingId: '請輸入帳號。',
  missingPassword: '請輸入密碼。',
  missingToken: '請輸入重設符記。',
  missingNewPassword: '請輸入新密碼。',
  mismatch: '兩次輸入的新密碼不一樣。',
  loginFailed: '帳號或密碼不正確。',
  tokenLoginFailed: '帳號或重設符記不正確。',
  throttled: '嘗試太頻繁，請稍後再試。',
  offline: '連不上伺服器，請檢查網路後再試。',
  tooShort: '新密碼太短，請換一組長一點的。',
  reused: '不能沿用原本的密碼，請換一組新的。',
  passwordFailed: '密碼沒有改成，請稍後再試。',
  expired: '登入已失效，請重新登入。',
} as const;
