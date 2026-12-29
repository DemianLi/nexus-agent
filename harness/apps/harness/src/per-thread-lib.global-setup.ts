import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { TestProject } from 'vitest/node';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));

/** `per-thread.integration.*` 起的是編好的 `lib/serve.js`：這次會真的跑到它們才編，其他測試不用等。 */
export default function setup(project: TestProject): void {
  if (process.env.NEXUS_SUPERVISOR_BIN === undefined) return;
  if (!project.vitest.state.getPaths().some((path) => path.includes('/src/per-thread.integration')))
    return;
  const start = performance.now();
  execFileSync('pnpm', ['run', 'build:lib'], { cwd: ROOT, stdio: 'inherit' });
  console.log(`量測 build:lib ${((performance.now() - start) / 1000).toFixed(1)}`);
}
