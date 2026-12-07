/**
 * 拿 `localStorage`。**光是讀這個全域就可能拋**（有些瀏覽器擋掉網站資料時是 `SecurityError`），
 * 所以連這一下也包起來。
 */
export function storage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** 拿 `sessionStorage`（只活在這個分頁）。讀這個全域一樣可能拋，同 {@link storage}。 */
export function sessionStore(): Storage | undefined {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
}
