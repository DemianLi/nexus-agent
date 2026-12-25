// @vitest-environment node
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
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

/** `dir` 底下（含子目錄）的 vitest 設定，相對 `web/` 的路徑。 */
function configsUnder(dir: string): string[] {
  return readdirSync(join(WEB, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP.has(entry.name) ? [] : configsUnder(path);
    return /^vitest.*\.config\.[cm]?[jt]s$/u.test(entry.name) ? [path] : [];
  });
}

const configs = configsUnder('').sort();

describe('web 的 vitest 設定', () => {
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
