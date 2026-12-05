import { existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { useTempDirs } from './temp-dirs.testkit.js';

describe('useTempDirs', () => {
  const temp = useTempDirs();
  let made: string[] = [];
  afterEach(() => {
    for (const path of made) expect(existsSync(path)).toBe(true);
  });

  it('依 base 與 mode 建目錄，只數 tempDir 建的', () => {
    const outer = temp.tempDir('temp-dirs-');
    const inner = temp.tempDir('inner-', { base: outer, mode: 0o750 });
    const file = temp.trackTemp(join(outer, 'patch.yml'));
    writeFileSync(file, '');
    expect(dirname(inner)).toBe(outer);
    expect(statSync(inner).mode & 0o777).toBe(0o750);
    expect(temp.dirCount()).toBe(2);
    made = [outer, inner, file];
  });

  it('前一個案例的路徑在它的 afterEach 之後刪掉，計數歸零', () => {
    for (const path of made) expect(existsSync(path)).toBe(false);
    expect(temp.dirCount()).toBe(0);
    made = [];
  });
});
