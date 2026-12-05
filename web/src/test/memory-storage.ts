/**
 * 一份活在記憶體裡的 `Storage`。
 *
 * Node 25 自帶的全域 `localStorage` 蓋住 jsdom 那一份的問題，已由 `vitest.shared.ts` 統一關掉（`--no-webstorage`，
 * #1602）；這份 stub 留著是為了每條測試之間隔離，上一條寫進去的不會留到下一條。
 */
export function memoryStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    clear: () => entries.clear(),
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => [...entries.keys()][index] ?? null,
    removeItem: (key) => void entries.delete(key),
    setItem: (key, value) => void entries.set(key, String(value)),
  };
}
