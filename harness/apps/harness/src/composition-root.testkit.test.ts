/**
 * `composition-root.testkit.ts` 給的根真的接著組合行程：清單上 `v2` 的列經橋掛上。只建葉子的根、不接一對的話
 * `goal` 那一列一個工具都不會登記，這裡就紅。
 */

import { afterEach, describe, expect, it } from 'vitest';

import { compositionRoots, requireCompositionBinary } from './composition-root.testkit.js';
import { OPTIONAL_ROWS_PATCH } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();
const roots = compositionRoots();

afterEach(() => roots.close());

describe('組合模式的測試根', () => {
  it('v2 的列經橋掛上', async () => {
    const root = await roots.open();
    const env = { [HARNESS_HOME_ENV]: temps.tempDir('nexus-composition-root-', { mode: 0o700 }) };
    const loaded = await loadDefaultPlugins(
      { env, patches: [OPTIONAL_ROWS_PATCH], warn: () => {} },
      { tree: root.tree },
    );
    expect(loaded.dropped).toEqual([]);
    expect(root.tree.kernelTools('goal')).toContain('create_goal');
  }, 60_000);

  it.each([undefined, ''])('缺組合行程（%j）直接拋，不跳過', (binary) => {
    expect(() => requireCompositionBinary({ NEXUS_COMPOSITION_BIN: binary })).toThrow(
      /NEXUS_COMPOSITION_BIN 沒設/,
    );
  });
});
