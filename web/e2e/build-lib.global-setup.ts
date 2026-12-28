import { execFileSync } from 'node:child_process';
import { globSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import {
  ROOT,
  workspacePackages,
  type WorkspacePackage,
} from '../../harness/scripts/workspace-packages';

/**
 * e2e 的 serve 起的是編好的 `lib/`（見 `serve.ts`），整輪開始時編一次，測到的才是目前的原始碼。編失敗就拋，整輪失敗。
 * 不比檔案新舊：`lib/serve.js` 載入的是每個 `@nexus/*` 套件各自的 `lib/`。
 */
export default function setup(): void {
  buildLib(ROOT, workspacePackages(), () =>
    execFileSync('pnpm', ['run', 'build:lib'], { cwd: ROOT, stdio: 'inherit' }),
  );
}

/**
 * 編完之後刪掉萬用字元 `imports`（`#settings/*`）底下沒有對應來源的 `.js`：`tsdown` 不清 `lib/`，來源改名或刪掉後，
 * 舊的那一份照樣載得到。只刪這些目錄、只在編完之後刪，同一個目錄裡正在跑的另一輪讀得到的現行檔案不會消失。
 */
export function buildLib(
  root: string,
  packages: readonly Pick<WorkspacePackage, 'dir' | 'manifest' | 'entries'>[],
  build: () => void,
): void {
  build();
  for (const { dir, manifest, entries } of packages) {
    for (const target of Object.values(manifest.imports ?? {})) {
      const pattern = /^\.\/(lib\/.+)\*\.js$/u.exec(target)?.[1];
      if (pattern === undefined) continue;
      for (const file of globSync(`${pattern}*.js`, { cwd: join(root, dir) })) {
        const name = file.slice('lib/'.length, -'.js'.length);
        if (!(name in entries)) rmSync(join(root, dir, file));
      }
    }
  }
}
