/**
 * 不等寫盤的 `node:fs/promises`：開出來的 handle，`sync` 直接回。檔案、目錄、連結與改名照樣真的做。
 *
 * 給不驗斷電的測試檔用，磁碟忙時它們才不會卡在 `fsync` 上撞逾時：
 *
 * ```ts
 * vi.mock('node:fs/promises', async (importOriginal) =>
 *   (await import('./no-fsync.testkit.js')).withoutFsync(await importOriginal()),
 * );
 * ```
 *
 * 驗寫盤順序與失敗的是 `attachment-store-durability.test.ts`，它不用這個。
 */

type FsPromises = typeof import('node:fs/promises');

export function withoutFsync(fs: FsPromises): FsPromises {
  return {
    ...fs,
    open: async (...args) => {
      const handle = await fs.open(...args);
      handle.sync = async () => {};
      return handle;
    },
  };
}
