import { execFileSync } from 'node:child_process';
import { globSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

import { ROOT, workspacePackages } from '../../harness/scripts/workspace-packages';

/** `tsc` 在 vendor 套件的 `prepare` 產的型別，不是 `tsdown` 的輸出。 */
const TYPES = join('lib', 'types') + sep;

/**
 * e2e 的 serve 起的是編好的 `lib/`（見 `serve.ts`），整輪開始時編一次，測到的才是目前的原始碼。編失敗就拋，整輪失敗。
 *
 * `tsdown` 不清 `lib/`，來源改名或刪掉後，舊的 `.js` 照樣載得到。所以編完之後，有編的套件 `lib/` 底下（`lib/types/` 除外）
 * 只留這一輪寫出來的 `.js`：`tsdown` 每次都重寫全部輸出（內容沒變也寫），修改時間早於開編的就是舊的。只在編成功之後刪、
 * 只刪開編前就在的檔，同一個目錄裡正在跑的另一輪讀得到的現行檔案不會消失。
 */
export default function setup(): void {
  // 開編的時間取自檔案系統：`Date.now()` 跟檔案的修改時間不是同一個時鐘，可能差幾毫秒。
  const stamp = join(ROOT, 'node_modules', `.build-lib-${process.pid}`);
  writeFileSync(stamp, '');
  const since = statSync(stamp).mtimeMs;
  rmSync(stamp);

  const started = performance.now();
  execFileSync('pnpm', ['run', 'build:lib'], { cwd: ROOT, stdio: 'inherit' });
  // 量測用：編 `lib/` 的秒數寫到這個檔，由 `.github/scripts/measure_e2e.py` 印。
  const measured = process.env.NEXUS_MEASURE_BUILD_FILE;
  if (measured) writeFileSync(measured, String((performance.now() - started) / 1000));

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
