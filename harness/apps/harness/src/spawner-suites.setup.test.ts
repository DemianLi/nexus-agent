import { describe, expect, it } from 'vitest';

import { dropCompositionForSpawnerSuites } from './spawner-suites.setup.js';

const LISTED = '/repo/harness/apps/harness/src/kernel-leaf.integration.test.ts';
const UNLISTED = '/repo/harness/apps/harness/src/model-rows-on-tree.test.ts';
const UNLISTED_INTEGRATION =
  '/repo/harness/apps/harness/src/kernel-host-interfaces.integration.test.ts';

function binaryAfter(skip: string | undefined, testPath: string | undefined): string | undefined {
  const env: NodeJS.ProcessEnv = {
    NEXUS_TEST_SPAWNER_SUITES: skip,
    NEXUS_COMPOSITION_BIN: '/bin/composition',
  };
  dropCompositionForSpawnerSuites(env, testPath);
  return env.NEXUS_COMPOSITION_BIN;
}

describe('哪些測試檔留給 sandbox-spawner 那一步', () => {
  it('要求跳過時，清單裡的檔拿掉組合行程', () => {
    expect(binaryAfter('skip', LISTED)).toBeUndefined();
  });

  it.each([UNLISTED, UNLISTED_INTEGRATION, undefined])('清單外的檔（%j）照跑', (testPath) => {
    expect(binaryAfter('skip', testPath)).toBe('/bin/composition');
  });

  it.each([undefined, '', 'run'])('沒要求跳過（%j）時清單裡的檔也照跑', (skip) => {
    expect(binaryAfter(skip, LISTED)).toBe('/bin/composition');
  });
});
