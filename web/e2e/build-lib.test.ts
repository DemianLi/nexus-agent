// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';

import e2eConfig from '../vitest.e2e.config';
import { buildLib } from './build-lib.global-setup';

const PACKAGES = [
  {
    dir: 'pkg',
    manifest: { name: 'pkg', imports: { '#settings/*': './lib/settings/*.js' } },
    entries: { index: 'src/index.ts', 'settings/kept': 'src/settings/kept.ts' },
  },
];

function tree(files: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'nexus-build-lib-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), '');
  }
  return root;
}

describe('e2e 開跑前編 lib', () => {
  it('e2e 的設定掛著它', () => {
    expect(e2eConfig.test?.globalSetup).toEqual(['e2e/build-lib.global-setup.ts']);
  });

  it('編完才刪：沒有來源的 #settings 舊檔刪掉，現行的與別處的檔留著', () => {
    const root = tree([
      'pkg/lib/settings/kept.js',
      'pkg/lib/settings/renamed-away.js',
      'pkg/lib/chunk-abc.js',
    ]);
    const stale = join(root, 'pkg/lib/settings/renamed-away.js');
    let staleAtBuild = false;
    buildLib(root, PACKAGES, () => (staleAtBuild = existsSync(stale)));
    expect(staleAtBuild).toBe(true);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(root, 'pkg/lib/settings/kept.js'))).toBe(true);
    expect(existsSync(join(root, 'pkg/lib/chunk-abc.js'))).toBe(true);
  });

  it('編失敗就往外拋', () => {
    const failure = new TypeError('build');
    expect(() =>
      buildLib(tree([]), PACKAGES, () => {
        throw failure;
      }),
    ).toThrow(failure);
  });
});
