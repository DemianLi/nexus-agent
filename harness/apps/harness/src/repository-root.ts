import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 找出 repo 根。
 *
 * **找不到就拋，不回退。** 用它的產生器與閘門都建立在「掃得到全部的 package」上，根算錯的話
 * 它們會安靜地掃到空的清單，然後回報零違規——一個永遠綠的 gate 比沒有 gate 更糟。
 *
 * @returns repo 根的絕對路徑。
 * @throws 往上找不到 `pnpm-workspace.yaml`，訊息帶著找過的起點。
 */
export function repositoryRoot(): string {
  const start = dirname(fileURLToPath(import.meta.url));
  let current = start;
  for (;;) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = dirname(current);
    if (parent === current) {
      throw new Error(`從 ${start} 往上找不到 pnpm-workspace.yaml，無法決定 repo 根`);
    }
    current = parent;
  }
}
