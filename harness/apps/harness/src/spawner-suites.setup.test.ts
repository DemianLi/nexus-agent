import { describe, expect, it } from 'vitest';

import { leftToSpawnerStep } from './spawner-suites.setup.js';

const LISTED = '/repo/harness/apps/harness/src/kernel-leaf.integration.test.ts';
const UNLISTED = '/repo/harness/apps/harness/src/model-rows-on-tree.test.ts';

describe('哪些測試檔留給 sandbox-spawner 那一步', () => {
  it('要求跳過時，清單裡的檔拿掉組合行程', () => {
    expect(leftToSpawnerStep({ NEXUS_TEST_SPAWNER_SUITES: 'skip' }, LISTED)).toBe(true);
  });

  it('清單外的檔照跑', () => {
    expect(leftToSpawnerStep({ NEXUS_TEST_SPAWNER_SUITES: 'skip' }, UNLISTED)).toBe(false);
  });

  it.each([undefined, '', 'run'])('沒要求跳過（%j）時清單裡的檔也照跑', (value) => {
    expect(leftToSpawnerStep({ NEXUS_TEST_SPAWNER_SUITES: value }, LISTED)).toBe(false);
  });
});
