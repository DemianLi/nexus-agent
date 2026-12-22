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

export function leftToSpawnerStep(env: NodeJS.ProcessEnv, testPath: string): boolean {
  return (
    env.NEXUS_TEST_SPAWNER_SUITES === 'skip' &&
    SPAWNER_STEP_SUITES.some((suite) => testPath.includes(`/src/${suite}.`))
  );
}

if (leftToSpawnerStep(process.env, expect.getState().testPath ?? '')) {
  delete process.env.NEXUS_COMPOSITION_BIN;
}
