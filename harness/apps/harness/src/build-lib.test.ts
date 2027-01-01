import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildLib } from '../../../scripts/build-lib.js';

/** `buildLib()` 看到的 repo 根、套件清單與 `pnpm run build:lib`：換成暫存目錄，不動真的 `lib/`。 */
const fake = vi.hoisted(() => ({
  root: '',
  build: vi.fn(),
  /** 換掉某次 `statSync`：沒設就照原本的讀；設了，它回什麼就是什麼。 */
  stat: undefined as undefined | ((path: string, read: () => unknown) => unknown),
}));

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  const statSync = (...args: Parameters<typeof real.statSync>) => {
    const read = () => real.statSync(...args);
    return fake.stat ? fake.stat(String(args[0]), read) : read();
  };
  return { ...real, statSync, default: { ...real, statSync } };
});
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFileSync: fake.build,
}));
vi.mock('../../../scripts/workspace-packages.js', () => ({
  get ROOT() {
    return fake.root;
  },
  workspacePackages: () => [{ dir: 'app' }, { dir: 'other' }],
}));

/** 改名後留在 `lib/` 的舊檔：寫死路徑起的入口、`#settings/*`、共用塊、另一個套件的入口、名字像 `types/` 的。 */
const STALE = [
  'app/lib/account-cli.js',
  'app/lib/settings/renamed-away.js',
  'app/lib/chunk-old.js',
  'other/lib/index.js',
  'app/lib/types-old.js',
];
/** 這一輪編出來的：有的原本就在（內容沒變也重寫），有的是新的。 */
const BUILT = ['app/lib/serve.js', 'app/lib/settings/kept.js', 'app/lib/chunk-new.js'];
/** 不是 `tsdown` 寫的。 */
const UNTOUCHED = ['app/lib/types/index.js', 'app/lib/serve.d.ts', 'app/src/old.js'];

const at = (file: string): string => join(fake.root, file);
const missing = (files: readonly string[]): string[] =>
  files.filter((file) => !existsSync(at(file)));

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
  fake.stat = undefined;
  return () => {
    vi.useRealTimers();
    rmSync(fake.root, { recursive: true, force: true });
  };
});

describe('測試開跑前編 lib 與清舊檔', () => {
  it('編完才刪：lib 底下只留這一輪寫出來的 .js，lib/types 與 lib 以外不動', () => {
    let missingAtBuild: string[] | undefined;
    fake.build.mockImplementation(() => {
      missingAtBuild = missing(STALE);
      for (const file of BUILT) write(file);
      // 等過檔案系統時間戳的刻度：開編時間若晚取（編完才取），剛寫的檔要比它舊。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    });
    buildLib();
    expect(fake.build).toHaveBeenCalledExactlyOnceWith(
      'pnpm',
      ['run', 'build:lib'],
      expect.objectContaining({ cwd: fake.root }),
    );
    expect(missingAtBuild).toEqual([]);
    expect(missing(STALE)).toEqual(STALE);
    expect(missing([...BUILT, ...UNTOUCHED])).toEqual([]);
    expect(readdirSync(at('node_modules'))).toEqual([]);
  });

  it('開編時間取自檔案系統：行程的時鐘快了也不刪這一輪編出來的檔', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2100-01-01'));
    fake.build.mockImplementation(() => {
      for (const file of BUILT) write(file);
    });
    buildLib();
    expect(missing(BUILT)).toEqual([]);
  });

  it('修改時間剛好等於開編時間的檔留著', () => {
    let since: number | undefined;
    fake.stat = (path, read) => {
      if (path === at('app/lib/serve.js')) return { mtimeMs: since };
      const stats = read() as { mtimeMs: number } | undefined;
      if (path.startsWith(at('node_modules'))) since = stats?.mtimeMs;
      return stats;
    };
    buildLib();
    expect(since).toBeTypeOf('number');
    expect(missing(['app/lib/serve.js'])).toEqual([]);
  });

  it.each(['讀修改時間之前', '讀完修改時間、刪之前'])('另一輪在%s刪掉舊檔，照樣編完', (when) => {
    const gone = at('app/lib/account-cli.js');
    let hit = false;
    fake.stat = (path, read) => {
      if (path !== gone) return read();
      hit = true;
      if (when === '讀修改時間之前') {
        rmSync(path);
        return read();
      }
      const stats = read();
      rmSync(path);
      return stats;
    };
    expect(buildLib).not.toThrow();
    expect(hit).toBe(true);
    expect(missing(STALE)).toEqual(STALE);
  });

  it('另一個行程的一輪在讀戳記之前整輪跑完，照樣編完', () => {
    const own = process.pid;
    const setPid = (value: number) =>
      Object.defineProperty(process, 'pid', { value, configurable: true, writable: true });
    let nested = false;
    fake.stat = (path, read) => {
      if (!nested && path.startsWith(at('node_modules'))) {
        nested = true;
        setPid(own + 1);
        try {
          buildLib();
        } finally {
          setPid(own);
        }
      }
      return read();
    };
    expect(buildLib).not.toThrow();
    expect(nested).toBe(true);
  });

  it('編失敗就往外拋，什麼都不刪', () => {
    const failure = new TypeError('build');
    fake.build.mockImplementation(() => {
      throw failure;
    });
    expect(buildLib).toThrow(failure);
    expect(missing(STALE)).toEqual([]);
  });
});
