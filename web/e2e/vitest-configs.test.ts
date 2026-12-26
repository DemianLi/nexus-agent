// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { vitestExecArgv } from '../vitest.shared';

/**
 * web 的每一份 vitest 設定都把 `vitestExecArgv` 交給 worker：少了它，vitest 主行程被殺之後 worker 與它起的 Chrome、
 * serve 會留下（[#4427](https://github.com/DemianLi/nexus-agent/issues/4427)）。掃檔名，之後新增的設定也在內。
 */

const WEB = fileURLToPath(new URL('../', import.meta.url));
const PRELOAD = new URL('../../vitest.orphan-exit.mjs', import.meta.url).href;

const SKIP = new Set(['node_modules', 'dist']);

/** `root` 的 `dir` 底下（含子目錄）的 vitest 設定，相對 `root` 的路徑。 */
function configsUnder(root: string, dir = ''): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP.has(entry.name) ? [] : configsUnder(root, path);
    return /^vitest.*\.config\.[cm]?[jt]s$/u.test(entry.name) ? [path] : [];
  });
}

const configs = configsUnder(WEB).sort();

describe('web 的 vitest 設定', () => {
  it('子目錄裡的也掃得到；相依套件、建置產物與共用片段不算', () => {
    const root = mkdtempSync(join(tmpdir(), 'nexus-vitest-configs-'));
    try {
      for (const path of [
        'a/vitest.x.config.mts',
        'node_modules/p/vitest.config.ts',
        'dist/vitest.config.js',
        'vitest.shared.ts',
        'vite.config.ts',
      ]) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), '');
      }
      expect(configsUnder(root)).toEqual([join('a', 'vitest.x.config.mts')]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('掃得到設定檔', () => {
    expect(configs).toEqual(
      expect.arrayContaining([
        'vitest.config.ts',
        'vitest.e2e.config.ts',
        'vitest.guard.config.ts',
      ]),
    );
  });

  it.each(configs)(
    '%s 把預載放進 worker 的 execArgv',
    async (config) => {
      const loaded = (await import(/* @vite-ignore */ pathToFileURL(join(WEB, config)).href)) as {
        default: { test?: { execArgv?: string[] } };
      };
      const argv = loaded.default.test?.execArgv ?? [];
      expect(argv).toEqual(expect.arrayContaining(vitestExecArgv));
      expect(argv[argv.indexOf(PRELOAD) - 1]).toBe('--import');
    },
    60_000,
  );
});
