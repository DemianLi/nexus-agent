import { execFileSync } from 'node:child_process';
import { globSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';

import type { TestProject } from 'vitest/node';

import { ROOT, workspacePackages } from '../../../scripts/workspace-packages.js';

/** `tsc` 在 vendor 套件的 `prepare` 產的型別，不是 `tsdown` 的輸出。 */
const TYPES = join('lib', 'types') + sep;

/**
 * `per-thread.integration.*` 起的是編好的 `lib/serve.js`：選到它們、而且設了 `NEXUS_SUPERVISOR_BIN`（沒設它們整組跳過）才編，
 * 其他測試不用等。watch 模式每次重跑前再判一次。編失敗就拋，整輪失敗。
 */
export default function setup(project: TestProject): void {
  // 先登記再編：vitest 不會再叫一次 `setup`，這裡編失敗而 watch 還開著時，重跑仍要再編。
  project.onTestsRerun((specifications) => buildFor(specifications.map((spec) => spec.moduleId)));
  buildFor(project.vitest.state.getPaths());
}

function buildFor(testFiles: readonly string[]): void {
  if (process.env.NEXUS_SUPERVISOR_BIN === undefined) return;
  if (testFiles.some((file) => basename(file).startsWith('per-thread.integration.'))) buildLib();
}

/**
 * `tsdown` 不清 `lib/`，來源改名或刪掉後，舊的 `.js` 照樣載得到。所以編完之後刪掉修改時間早於開編的 `.js`（`lib/types/` 除外）：
 * `tsdown` 每次都重寫全部輸出。編成功才刪，同一個目錄裡正在跑的另一輪讀得到的現行檔案不會消失。
 * 規則跟 `web/e2e/build-lib.global-setup.ts` 一樣；harness 不能引用 web 的檔（`check_boundary.py`），改一邊要改兩邊。
 */
function buildLib(): void {
  // 開編的時間取自檔案系統：`Date.now()` 跟檔案的修改時間不是同一個時鐘，可能差幾毫秒。
  const stamp = join(ROOT, 'node_modules', `.build-lib-${process.pid}`);
  writeFileSync(stamp, '');
  const since = statSync(stamp).mtimeMs;
  rmSync(stamp);

  execFileSync('pnpm', ['run', 'build:lib'], { cwd: ROOT, stdio: 'inherit' });

  for (const { dir } of workspacePackages()) {
    for (const file of globSync('lib/**/*.js', { cwd: join(ROOT, dir) })) {
      if (file.startsWith(TYPES)) continue;
      const path = join(ROOT, dir, file);
      // 另一輪可能剛好先刪掉了。
      const mtime = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
      if (mtime !== undefined && mtime < since) rmSync(path, { force: true });
    }
  }
}
