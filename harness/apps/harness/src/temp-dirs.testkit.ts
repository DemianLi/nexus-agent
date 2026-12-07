import { chmodSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach } from 'vitest';

/**
 * 在測試檔頂層或 `describe` 裡呼叫：它當場註冊 `afterEach`，刪掉這個案例建的與登記的路徑。
 * vitest 的 `afterEach` 後註冊的先跑，所以呼叫要放在檔內的 `afterEach` 之前，才會等那些資源關完才刪。
 */
export function useTempDirs() {
  const paths: string[] = [];
  let made = 0;
  afterEach(() => {
    made = 0;
    for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
  }, 60_000);

  function trackTemp(path: string): string {
    paths.push(path);
    return path;
  }

  return {
    trackTemp,
    tempDir(prefix: string, options: { base?: string; mode?: number } = {}): string {
      const dir = trackTemp(mkdtempSync(join(options.base ?? tmpdir(), prefix)));
      made += 1;
      if (options.mode !== undefined) chmodSync(dir, options.mode);
      return dir;
    },
    dirCount: (): number => made,
  };
}

/** 把檔的 mtime 撥到現在之後 `seconds` 秒，讓下一次 stat 看得出變了（同一毫秒內改兩次時 mtime 可能一樣）。 */
export function touchLater(file: string, seconds: number): void {
  const at = new Date(Date.now() + seconds * 1000);
  utimesSync(file, at, at);
}
