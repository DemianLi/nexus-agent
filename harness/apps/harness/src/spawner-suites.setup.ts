/**
 * CI 上跑整套 harness 的 job 設了 `NEXUS_COMPOSITION_BIN`（行程內測試要真的組合行程），但下面這幾支整合測試已經在
 * `sandbox-spawner` 那一步跑（它另有監督行程、hooks 版與 Landlock 要求），這裡替它們拿掉那個變數，照舊跳過、不跑第二次。
 * 只在 `NEXUS_TEST_SPAWNER_SUITES=skip` 時做；清單要等於 `ci.yml` 那一步的篩選（`test_ci_workflow.py` 釘住）。
 */

import { expect } from 'vitest';

const SPAWNER_STEP_SUITES = [
  'sandbox-spawner.integration',
  'git-sandbox.integration',
  'mcp-sandbox.integration',
  'kernel-file-lock.integration',
  'kernel-leaf.integration',
  'kernel-tree-commit.integration',
  'kernel-conformance.integration',
  'per-thread.integration',
  'cli-composition.integration',
  'serve-composition.integration',
];

/** 這支測試檔是不是要拿掉組合行程：環境要求跳過，而且它在上面的清單裡。 */
export function leftToSpawnerStep(env: NodeJS.ProcessEnv, testPath: string): boolean {
  return (
    env.NEXUS_TEST_SPAWNER_SUITES === 'skip' &&
    SPAWNER_STEP_SUITES.some((suite) => testPath.includes(`/src/${suite}.`))
  );
}

if (leftToSpawnerStep(process.env, expect.getState().testPath ?? '')) {
  delete process.env.NEXUS_COMPOSITION_BIN;
}
