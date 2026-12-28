import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * e2e 的 serve 起的是編好的 `lib/`（見 `serve.ts`），整輪開始時編一次，測到的才是目前的原始碼。編失敗就拋，整輪失敗。
 * 不比檔案新舊：`lib/serve.js` 載入的是每個 `@nexus/*` 套件各自的 `lib/`。
 */
export default function buildLib(): void {
  execFileSync('pnpm', ['run', 'build:lib'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: 'inherit',
  });
}
