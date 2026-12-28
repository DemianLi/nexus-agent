// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import e2eConfig from '../vitest.e2e.config';
import setup from './build-lib.global-setup';

/** `setup()` 看到的 repo 根、套件清單與 `pnpm run build:lib`：換成暫存目錄，不動真的 `lib/`。 */
const fake = vi.hoisted(() => ({ root: '', build: vi.fn() }));

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFileSync: fake.build,
}));
vi.mock('../../harness/scripts/workspace-packages', () => ({
  get ROOT() {
    return fake.root;
  },
  workspacePackages: () => [{ dir: 'app' }, { dir: 'other' }],
}));

/** 改名後留在 `lib/` 的舊檔：寫死路徑起的入口、`#settings/*`、共用塊、另一個套件的入口。 */
const STALE = [
  'app/lib/account-cli.js',
  'app/lib/settings/renamed-away.js',
  'app/lib/chunk-old.js',
  'other/lib/index.js',
];
/** 這一輪編出來的：有的原本就在（內容沒變也重寫），有的是新的。 */
const BUILT = ['app/lib/serve.js', 'app/lib/settings/kept.js', 'app/lib/chunk-new.js'];
/** 不是 `tsdown` 寫的。 */
const UNTOUCHED = ['app/lib/types/index.js', 'app/src/old.js'];

const at = (file: string): string => join(fake.root, file);

function write(file: string): void {
  mkdirSync(dirname(at(file)), { recursive: true });
  writeFileSync(at(file), '');
}

beforeEach(() => {
  fake.root = mkdtempSync(join(tmpdir(), 'nexus-build-lib-'));
  mkdirSync(at('node_modules'));
  const past = new Date('2000-01-01');
  for (const file of [...STALE, 'app/lib/serve.js', ...UNTOUCHED]) {
    write(file);
    utimesSync(at(file), past, past);
  }
  fake.build.mockReset();
  return () => rmSync(fake.root, { recursive: true, force: true });
});

describe('e2e 開跑前編 lib', () => {
  it('e2e 的設定掛著它', () => {
    expect(e2eConfig.test?.globalSetup).toEqual(['e2e/build-lib.global-setup.ts']);
  });

  it('編完才刪：lib 底下只留這一輪寫出來的 .js，lib/types 與 lib 以外不動', () => {
    let presentAtBuild: boolean[] = [];
    fake.build.mockImplementation(() => {
      presentAtBuild = STALE.map((file) => existsSync(at(file)));
      for (const file of BUILT) write(file);
    });
    setup();
    expect(fake.build).toHaveBeenCalledExactlyOnceWith(
      'pnpm',
      ['run', 'build:lib'],
      expect.objectContaining({ cwd: fake.root }),
    );
    expect(presentAtBuild).toEqual(STALE.map(() => true));
    expect(STALE.filter((file) => existsSync(at(file)))).toEqual([]);
    expect([...BUILT, ...UNTOUCHED].filter((file) => !existsSync(at(file)))).toEqual([]);
  });

  it('編失敗就往外拋，什麼都不刪', () => {
    const failure = new TypeError('build');
    fake.build.mockImplementation(() => {
      throw failure;
    });
    expect(() => setup()).toThrow(failure);
    expect(STALE.filter((file) => !existsSync(at(file)))).toEqual([]);
  });
});
