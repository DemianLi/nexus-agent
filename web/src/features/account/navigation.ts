/**
 * 離開這一頁的兩種方式。元件把它們當成可注入的參數：測試換成記錄呼叫的假函式，不去動 `window.location`。
 *
 * `replace` 不留歷史紀錄：登入之後按上一頁不會回到登入表單，登出之後也不會回到對話。網址一律相對（`./`、`./login`），
 * 掛在子路徑底下照樣對。
 *
 * @module
 */

export type Navigate = (url: string) => void;

export const replaceLocation: Navigate = (url) => window.location.replace(url);

export const reloadPage = (): void => window.location.reload();

/** 進對話：從 `/login` 解出 `/`。 */
export const CONVERSATION_URL = './';

/** 登入頁：從 `/` 解出 `/login`。 */
export const LOGIN_URL = './login';
