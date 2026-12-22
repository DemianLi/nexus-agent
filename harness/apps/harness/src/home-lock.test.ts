/**
 * home 鎖本身：真的 kernel flock（拿鎖的是系統 perl）——同一個
 * 行程對同一個鎖檔開兩次，flock 一樣互斥，兩個把手就是兩個行程的縮影。產品路徑的接線在 `serve-home-lock.test.ts`。
 */

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { acquireHomeLock, HOME_LOCK_FILE_NAME, HomeInUseError, HomeLock } from './home-lock.js';
import { spawnerFlock } from './kernel-file-lock.js';
import { lockWithFdCopy, perlFlock } from './test-flock.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

let dir: string;

beforeEach(async () => {
  dir = temps.tempDir('nexus-home-lock-unit-');
});

function held(outcome: Awaited<ReturnType<typeof acquireHomeLock>>): HomeLock {
  if (!(outcome instanceof HomeLock)) throw new Error('沒拿到鎖');
  return outcome;
}

describe('acquireHomeLock', () => {
  it('home 不在就建（0700），鎖檔 0600 而且是空的（不寫 PID）', async () => {
    const home = join(dir, 'nested', 'home');
    const lock = held(await acquireHomeLock(home));

    expect((await stat(home)).mode & 0o777).toBe(0o700);
    const lockPath = join(home, HOME_LOCK_FILE_NAME);
    expect((await stat(lockPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(lockPath, 'utf8')).toBe('');
    await lock.release();
  });

  it('握著的時候第二次拿拋 HomeInUseError，訊息有 home 與鎖檔；放掉之後拿得到', async () => {
    const first = held(await acquireHomeLock(dir));

    const attempt = acquireHomeLock(dir);
    await expect(attempt).rejects.toThrow(HomeInUseError);
    await expect(attempt).rejects.toMatchObject({
      home: dir,
      lockPath: join(dir, HOME_LOCK_FILE_NAME),
    });

    await first.release();
    await held(await acquireHomeLock(dir)).release();
  });

  it('release 呼叫第二次是 no-op，而且不刪鎖檔', async () => {
    const lock = held(await acquireHomeLock(dir));
    await lock.release();
    await lock.release();
    expect((await stat(join(dir, HOME_LOCK_FILE_NAME))).isFile()).toBe(true);
  });

  it('別的行程握著鎖 fd 的副本：release 之後仍拿得到', async () => {
    const copy = lockWithFdCopy(perlFlock(spawnerFlock));
    try {
      const first = held(await acquireHomeLock(dir, copy.lock));
      await expect(acquireHomeLock(dir)).rejects.toThrow(HomeInUseError);
      await first.release();
      const again = held(await acquireHomeLock(dir));
      expect(copy.children.map((child) => child.exitCode)).toEqual([null]);
      await again.release();
    } finally {
      await copy.stop();
    }
  });

  it('放鎖失敗：release 拋那個錯，之後仍拿得到', async () => {
    const real = perlFlock(spawnerFlock);
    const first = held(
      await acquireHomeLock(dir, async (fd) => {
        await real(fd);
        return async () => {
          throw new Error('unlock boom');
        };
      }),
    );
    await expect(first.release()).rejects.toThrow('unlock boom');
    await held(await acquireHomeLock(dir)).release();
  });

  it('不同 home 互不影響', async () => {
    const a = held(await acquireHomeLock(join(dir, 'a')));
    const b = held(await acquireHomeLock(join(dir, 'b')));
    await a.release();
    await b.release();
  });

  it('平台不支援：回 unavailable，不拋；EACCES：原樣拋', async () => {
    const outcome = await acquireHomeLock(dir, async () => {
      throw Object.assign(new Error('no flock here'), { code: 'ERR_FLOCK_UNAVAILABLE' });
    });
    expect(outcome).toEqual({ unavailable: 'no flock here' });

    await expect(
      acquireHomeLock(dir, async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }),
    ).rejects.toThrow('denied');
  });
});
