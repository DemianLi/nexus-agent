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
