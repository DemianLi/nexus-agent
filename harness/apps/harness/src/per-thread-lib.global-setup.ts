import { basename } from 'node:path';

import type { TestProject } from 'vitest/node';

import { buildLib } from '../../../scripts/build-lib.js';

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
