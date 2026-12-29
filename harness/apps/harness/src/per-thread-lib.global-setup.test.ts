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
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';

import setup from './per-thread-lib.global-setup.js';

/** `setup()` 看到的 repo 根、套件清單與 `pnpm run build:lib`：換成暫存目錄，不動真的 `lib/`。 */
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

const PER_THREAD = '/repo/harness/apps/harness/src/per-thread.integration.front.test.ts';
const OTHERS = [
  '/repo/harness/apps/harness/src/serve-composition.integration.test.ts',
  '/repo/harness/apps/harness/src/per-thread-mcp-report.test.ts',
];

/** 改名後留在 `lib/` 的舊檔：入口、`#settings/*`、另一個套件的入口、名字像 `types/` 的。 */
const STALE = [
  'app/lib/account-cli.js',
  'app/lib/settings/renamed-away.js',
  'other/lib/index.js',
  'app/lib/types-old.js',
];
/** 這一輪編出來的：有的原本就在（內容沒變也重寫），有的是新的。 */
const BUILT = ['app/lib/serve.js', 'app/lib/chunk-new.js'];
/** 不是 `tsdown` 寫的。 */
const UNTOUCHED = ['app/lib/types/index.js', 'app/lib/serve.d.ts', 'app/src/old.js'];

const at = (file: string): string => join(fake.root, file);
const missing = (files: readonly string[]): string[] =>
  files.filter((file) => !existsSync(at(file)));

function write(file: string): void {
  mkdirSync(dirname(at(file)), { recursive: true });
  writeFileSync(at(file), '');
}

/** 開跑一輪；回傳 watch 模式重跑時 vitest 會呼叫的那一支。 */
function run(testFiles: readonly string[]): (testFiles: readonly string[]) => void {
  let rerun: ((specifications: { moduleId: string }[]) => void) | undefined;
  setup({
    vitest: { state: { getPaths: () => [...testFiles] } },
    onTestsRerun: (listener: typeof rerun) => {
      rerun = listener;
    },
  } as unknown as TestProject);
  return (files) => rerun!(files.map((moduleId) => ({ moduleId })));
}

beforeEach(() => {
  fake.root = mkdtempSync(join(tmpdir(), 'nexus-per-thread-lib-'));
  mkdirSync(at('node_modules'));
  const past = new Date('2000-01-01');
  for (const file of [...STALE, 'app/lib/serve.js', ...UNTOUCHED]) {
    write(file);
    utimesSync(at(file), past, past);
  }
  fake.build.mockReset();
  fake.stat = undefined;
  vi.stubEnv('NEXUS_SUPERVISOR_BIN', '/bin/nexus-supervisor');
  return () => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(fake.root, { recursive: true, force: true });
  };
});

describe('per-thread 整合測試開跑前編 lib', () => {
  it.each(['vitest.config.ts', 'vitest.native.config.ts'])('%s 掛著它', async (config) => {
    const path = fileURLToPath(new URL(`../${config}`, import.meta.url));
    const loaded = (await import(/* @vite-ignore */ path)) as {
      default: { test?: { globalSetup?: string[] } };
    };
    expect(loaded.default.test?.globalSetup).toEqual(['./src/per-thread-lib.global-setup.ts']);
  });

  it('選到 per-thread 整合測試就編一次', () => {
    run([...OTHERS, PER_THREAD]);
    expect(fake.build).toHaveBeenCalledExactlyOnceWith(
      'pnpm',
      ['run', 'build:lib'],
      expect.objectContaining({ cwd: fake.root }),
    );
  });

  it('沒選到、或沒設 NEXUS_SUPERVISOR_BIN 時不編，也不動 lib', () => {
    run(OTHERS);
    vi.stubEnv('NEXUS_SUPERVISOR_BIN', undefined);
    run([PER_THREAD])([PER_THREAD]);
    expect(fake.build).not.toHaveBeenCalled();
    expect(missing(STALE)).toEqual([]);
  });

  it('watch 重跑照那一次選到的檔再判一次', () => {
    const rerun = run(OTHERS);
    rerun(OTHERS);
    expect(fake.build).not.toHaveBeenCalled();
    rerun([PER_THREAD]);
    rerun([PER_THREAD]);
    expect(fake.build).toHaveBeenCalledTimes(2);
  });

  it('第一次編失敗，之後 watch 重跑照樣再編', () => {
    const failure = new TypeError('build');
    fake.build.mockImplementation(() => {
      throw failure;
    });
    let rerun: ((specifications: { moduleId: string }[]) => void) | undefined;
    const project = {
      vitest: { state: { getPaths: () => [PER_THREAD] } },
      onTestsRerun: (listener: typeof rerun) => {
        rerun = listener;
      },
    } as unknown as TestProject;
    expect(() => setup(project)).toThrow(failure);
    expect(() => rerun?.([{ moduleId: PER_THREAD }])).toThrow(failure);
    expect(fake.build).toHaveBeenCalledTimes(2);
  });

  it('編完才刪：lib 底下只留這一輪寫出來的 .js，lib/types 與 lib 以外不動', () => {
    let missingAtBuild: string[] | undefined;
    fake.build.mockImplementation(() => {
      missingAtBuild = missing(STALE);
      for (const file of BUILT) write(file);
      // 等過檔案系統時間戳的刻度：開編時間若晚取（編完才取），剛寫的檔要比它舊。
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    });
    run([PER_THREAD]);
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
    run([PER_THREAD]);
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
    run([PER_THREAD]);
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
    expect(() => run([PER_THREAD])).not.toThrow();
    expect(hit).toBe(true);
    expect(missing(STALE)).toEqual(STALE);
  });

  it('編失敗就往外拋，什麼都不刪', () => {
    const failure = new TypeError('build');
    fake.build.mockImplementation(() => {
      throw failure;
    });
    expect(() => run([PER_THREAD])).toThrow(failure);
    expect(missing(STALE)).toEqual([]);
  });
});
