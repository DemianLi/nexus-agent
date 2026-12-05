/**
 * 排沙箱讀根清單時探路用的（`ripgrep-sandbox.ts`、`git-sandbox.ts`）：問不到就當沒有，不拋。
 *
 * @module
 */

import { readFile, stat } from 'node:fs/promises';

/** 路徑是不是那一種；`stat` 失敗是 `false`。 */
export function isKind(path: string, kind: 'isFile' | 'isDirectory'): Promise<boolean> {
  return stat(path).then(
    (found) => found[kind](),
    () => false,
  );
}

/** 讀成文字；讀不到是 `undefined`。 */
export function readText(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch(() => undefined);
}
