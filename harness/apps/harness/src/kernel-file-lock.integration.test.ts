/**
 * 真的 spawner 拿真的鎖：走 `lockFileExclusive`，第二個行程搶不到，持有者 SIGKILL 之後拿得到。
 * 只在 Linux 跑，`NEXUS_SPAWNER_BIN` 指到執行檔；CI 的 `sandbox-spawner` job 會設，其他地方跳過。
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';

import { exitWithParentArgv } from './exit-with-parent.fixture.js';
import { lockFileExclusive, spawnerFlock } from './kernel-file-lock.js';
import { lockWithFdCopy } from './test-flock.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const BINARY = process.env.NEXUS_SPAWNER_BIN;

let dir: string;

beforeEach(() => {
  dir = temps.tempDir('nexus-kernel-lock-real-');
});

describe.skipIf(BINARY === undefined)('真的 spawner', () => {
  const lock = spawnerFlock(BINARY);

  it('同行程的第二個把手搶不到；第一個關了才拿得到', async () => {
    const path = join(dir, 'x.lock');
    const first = await lockFileExclusive(path, lock);
    if (!('held' in first)) throw new Error('沒拿到鎖');
    expect(await lockFileExclusive(path, lock)).toEqual({ contended: true });
    await first.held.close();
    const again = await lockFileExclusive(path, lock);
    if (!('held' in again)) throw new Error('放了還拿不到');
    await again.held.close();
  });

  it('別的行程握著鎖 fd 的副本：release 之後仍拿得到', async () => {
    const path = join(dir, 'x.lock');
    const copy = lockWithFdCopy(lock);
    try {
      const first = await lockFileExclusive(path, copy.lock);
      if (!('held' in first)) throw new Error('沒拿到鎖');
      await first.release();
      const again = await lockFileExclusive(path, lock);
      expect(copy.children.map((child) => child.exitCode)).toEqual([null]);
      if (!('held' in again)) throw new Error('放了還拿不到');
      await again.release();
    } finally {
      await copy.stop();
    }
  });

  it('別的行程握著：搶不到；它被 SIGKILL 之後拿得到', async () => {
    const path = join(dir, 'x.lock');
    const holder = spawn(
      process.execPath,
      [
        ...exitWithParentArgv(),
        '--import',
        'tsx',
        fileURLToPath(new URL('./kernel-file-lock-holder.fixture.ts', import.meta.url)),
        BINARY as string,
        path,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const [first] = (await once(holder.stdout, 'data')) as [Buffer];
    expect(first.toString().trim()).toBe('held');
    expect(await lockFileExclusive(path, lock)).toEqual({ contended: true });
    holder.kill('SIGKILL');
    await once(holder, 'exit');
    const after = await lockFileExclusive(path, lock);
    if (!('held' in after)) throw new Error('持有者死了還拿不到');
    await after.held.close();
  });
});
