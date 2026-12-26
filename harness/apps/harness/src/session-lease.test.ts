/**
 * 寫租約。
 *
 * **搶鎖那幾條測的是真的 kernel 鎖**，沒有替身：同一個行程開兩次同一個鎖檔，flock 一樣互斥
 * （以 open file description 為單位），所以兩個把手就是兩個行程的縮影。
 *
 * **這個檔不等寫盤**：`node:fs/promises` 開出來的把手，`sync` 與 `datasync` 直接成功。這裡問的是誰拿得到鎖，
 * 不問斷電；等寫盤的時間跟著磁碟當下有多忙走，撞得到測試逾時。檔案照樣真的寫。實體化的寫盤順序由
 * `jsonl-session-store-materialize.test.ts` 守，每批追加的寫盤次數由 `jsonl-append-failure.test.ts` 守。
 */

import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SESSION_LOG_FORMAT_VERSION,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionCorruptionError,
} from '@nexus/core';
import type { SessionEvent, StoredSessionHeader } from '@nexus/core';

import {
  handOverSessionWriter,
  openJsonlSessionStore,
  sessionPathsIn,
} from './jsonl-session-store.js';
import { spawnerFlock } from './kernel-file-lock.js';
import { rewriteSessionHeader } from './session-files.fixture.js';
import { createSessionLogBudget } from './session-log-budget.js';
import { acquireSessionLease, SessionWriteLease } from './session-lease.js';
import type { TryLock } from './session-lease.js';
import { failFirstUnlock, lockWithFdCopy, perlFlock } from './test-flock.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      handle.sync = async () => {};
      handle.datasync = async () => {};
      return handle;
    },
  };
});

let dir: string;

const { tempDir } = useTempDirs();
beforeEach(() => {
  dir = tempDir('nexus-lease-');
});

function header(id: string): StoredSessionHeader {
  return { version: SESSION_LOG_FORMAT_VERSION, id, createdAt: 1, cwd: '/tmp' };
}

/** 一筆讀方收得下的事件。內容不重要，store 只驗 `type`／`time`／`seq`。 */
function event(seq: number): SessionEvent {
  return { type: 'model/usage', seq, time: 1, data: {} } as unknown as SessionEvent;
}

/** 一個永遠失敗、帶著 `code` 的拿鎖。 */
function failing(code: string): TryLock {
  return async () => {
    throw Object.assign(new Error(`boom ${code}`), { code });
  };
}

/** 寫一份一筆的會話然後關掉——後面要接的那一份。 */
async function written(id = 'cli'): Promise<void> {
  const stored = openJsonlSessionStore({ directory: dir }).create(header(id));
  await stored.append([event(0)]);
  await stored.close();
}

describe('兩個把手搶同一份', () => {
  it('寫著的那個還開著，另一個接不了；它關了才接得了', async () => {
    const writer = openJsonlSessionStore({ directory: dir }).create(header('cli'));
    await writer.append([event(0)]);

    const other = openJsonlSessionStore({ directory: dir });
    await expect(other.resume('cli')).rejects.toThrow(SessionAlreadyOwnedError);

    await writer.close();
    const resumed = await other.resume('cli');
    expect(resumed.events).toHaveLength(1);
    await resumed.stored.close();
  });

  it('兩次續接同一份：第二次拋，訊息帶會話 id', async () => {
    await written();
    const first = await openJsonlSessionStore({ directory: dir }).resume('cli');
    await expect(openJsonlSessionStore({ directory: dir }).resume('cli')).rejects.toThrow(
      /會話 "cli" 已經有另一個寫入把手握著/,
    );
    await first.stored.close();
  });

  /** 續接在讀之前就拿了租約；一筆都沒寫就關，`#handle` 從來沒開過——租約照樣要放。 */
  it('一筆都沒寫就關的續接把手，也把租約放掉', async () => {
    await written();
    const first = await openJsonlSessionStore({ directory: dir }).resume('cli');
    await first.stored.close();
    const second = await openJsonlSessionStore({ directory: dir }).resume('cli');
    await second.stored.close();
  });

  it('讀壞了的續接不佔著租約', async () => {
    await written();
    const restore = await rewriteSessionHeader(dir, 'cli', () => '{壞的');
    await expect(openJsonlSessionStore({ directory: dir }).resume('cli')).rejects.toThrow(
      SessionCorruptionError,
    );

    await restore();
    const resumed = await openJsonlSessionStore({ directory: dir }).resume('cli');
    await resumed.stored.close();
  });
});

describe('放鎖不靠最後一個 fd 關掉', () => {
  it('別的行程握著鎖 fd 的副本：release 之後仍拿得到', async () => {
    const path = join(dir, 'x.lock');
    const copy = lockWithFdCopy(perlFlock(spawnerFlock));
    try {
      const first = await acquireSessionLease(path, 'x', copy.lock);
      await expect(acquireSessionLease(path, 'x')).rejects.toThrow(SessionAlreadyOwnedError);
      if (!(first instanceof SessionWriteLease)) throw new Error('沒拿到鎖');
      await first.release();
      const again = await acquireSessionLease(path, 'x');
      expect(copy.children.map((child) => child.exitCode)).toEqual([null]);
      if (!(again instanceof SessionWriteLease)) throw new Error('放了還拿不到');
      await again.release();
    } finally {
      await copy.stop();
    }
  });
});

describe('放鎖失敗', () => {
  function failingUnlock(): TryLock {
    const real = perlFlock(spawnerFlock);
    return async (fd) => {
      await real(fd);
      return async () => {
        throw Object.assign(new Error('unlock boom'), { code: 'EIO' });
      };
    };
  }

  it('release 拋放鎖的錯，fd 照樣關掉', async () => {
    const path = join(dir, 'x.lock');
    const first = await acquireSessionLease(path, 'x', failingUnlock());
    if (!(first instanceof SessionWriteLease)) throw new Error('沒拿到鎖');
    await expect(first.release()).rejects.toThrow('unlock boom');
    const again = await acquireSessionLease(path, 'x');
    if (!(again instanceof SessionWriteLease)) throw new Error('fd 沒關');
    await again.release();
  });

  it('交出失敗的把手不再寫（它手上已經沒有租約）', async () => {
    await written();
    const resumed = await openJsonlSessionStore({ directory: dir, lock: failingUnlock() }).resume(
      'cli',
    );
    await expect(handOverSessionWriter(resumed.stored)).rejects.toThrow('unlock boom');
    await expect(resumed.stored.append([event(1)])).rejects.toThrow('已經交出去');
    await resumed.stored.close();
  });

  it('續接放舊路徑的鎖失敗：這次拒絕、不留把手與額度，同一條馬上接得回來', async () => {
    await written();
    const names = await readdir(dir, { recursive: true });
    await rm(join(dir, names.find((name) => name.endsWith('.header.json')) as string));
    const log = join(dir, names.find((name) => name.endsWith('.jsonl')) as string);
    const roomForOneLog = (await stat(log)).size * 1.5;
    const store = openJsonlSessionStore({
      directory: dir,
      lock: failFirstUnlock(perlFlock(spawnerFlock)),
      logBudget: createSessionLogBudget(roomForOneLog),
    });
    await expect(store.resume('cli')).rejects.toThrow('unlock boom');
    const again = await store.resume('cli');
    await again.stored.close();
  });

  it('第一次寫入失敗、收回時放鎖又失敗：拋原本的錯，放鎖的錯進日誌', async () => {
    const warnings: string[] = [];
    const stored = openJsonlSessionStore({
      directory: dir,
      lock: failFirstUnlock(perlFlock(spawnerFlock)),
      warn: (message) => warnings.push(message),
      openLog: async () => {
        throw new Error('ENOSPC: no space left');
      },
    }).create(header('cli'));
    await expect(stored.append([event(0)])).rejects.toThrow(/^ENOSPC/);
    expect(warnings.join('\n')).toContain('unlock boom');
    await stored.close();
  });

  it('撞名收回之後租約放掉了，別人接得了', async () => {
    const stored = openJsonlSessionStore({ directory: dir }).create(header('cli'));
    await written();
    await expect(stored.append([event(0)])).rejects.toThrow(SessionAlreadyExistsError);
    const theirs = await openJsonlSessionStore({ directory: dir }).resume('cli');
    await theirs.stored.close();
    await stored.close();
  });

  it('放掉租約重來時放鎖失敗：原因寫在錯誤訊息裡', async () => {
    await written();
    const tombstone = sessionPathsIn(dir, 'cli').tombstone;
    const inner = failFirstUnlock(perlFlock(spawnerFlock));
    const lock: TryLock = async (fd) => {
      const unlock = await inner(fd);
      await rm(tombstone, { force: true });
      return unlock;
    };
    await expect(openJsonlSessionStore({ directory: dir, lock }).resume('cli')).rejects.toThrow(
      /放掉租約重來.*unlock boom/,
    );
  });

  it('會話把手的 close 把放鎖的錯報出來', async () => {
    const stored = openJsonlSessionStore({ directory: dir, lock: failingUnlock() }).create(
      header('cli'),
    );
    await stored.append([event(0)]);
    await expect(stored.close()).rejects.toThrow('unlock boom');
  });
});

describe('同一個把手同時實體化兩次', () => {
  /**
   * 協調器的背景寫入與 `flush` 排在不同的隊伍上，第一次實體化時兩條都可能進 `#materialize`。
   * 各自去拿租約的話，第二條撞上**自己的**鎖，拋出一句「另一個行程還開著它」。
   */
  it('一份全新的會話同時 append 與 flush：兩個都成功，日誌只有那一筆', async () => {
    const stored = openJsonlSessionStore({ directory: dir }).create(header('cli'));
    await Promise.all([stored.append([event(0)]), stored.flush()]);
    await stored.close();

    const back = await openJsonlSessionStore({ directory: dir }).resume('cli');
    expect(back.events).toHaveLength(1);
    await back.stored.close();
  });
});

describe('一份會話一把', () => {
  /**
   * run 目錄裝著 root 與它的 subagent。整個目錄一把的話，root 會跟**自己的** subagent 搶——
   * 那個錯只在 subagent 出生時才冒出來，所以這一條要兩份都真的寫。
   */
  it('root 與它的 subagent 在同一個 run 目錄裡各拿各的', async () => {
    const store = openJsonlSessionStore({ directory: dir });
    const root = store.create(header('cli'));
    const sub = store.create({ ...header('cli/run-1'), parentSession: 'cli' });
    await root.append([event(0)]);
    await sub.append([event(0)]);

    // 鎖檔在各自的會話目錄裡（`sessionDirectoryName`：`/` 編成 `~002F`）。
    const locks = (await readdir(dir, { recursive: true }))
      .filter((name) => name.endsWith('.lock'))
      .sort();
    expect(locks).toEqual([join('cli', 'session.lock'), join('cli~002Frun-1', 'session.lock')]);
    await root.close();
    await sub.close();
  });
});

describe('打錯的 --resume', () => {
  it('沒有這份會話：不建目錄、不留鎖檔', async () => {
    const nowhere = join(dir, 'nope');
    await expect(openJsonlSessionStore({ directory: nowhere }).resume('cli')).rejects.toThrow(
      /裡沒有會話 "cli"/,
    );
    await expect(openJsonlSessionStore({ directory: dir }).resume('cli')).rejects.toThrow(
      /裡沒有會話 "cli"/,
    );
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('失敗分三種，只有「這個平台沒有」退到不鎖', () => {
  it('ERR_FLOCK_UNAVAILABLE：退到不鎖，帶著原本那句話', async () => {
    const code = 'ERR_FLOCK_UNAVAILABLE';
    const outcome = await acquireSessionLease(join(dir, 'x.lock'), 'x', failing(code));
    expect(outcome).toEqual({ unavailable: `boom ${code}` });
  });

  it.each(['EAGAIN', 'EWOULDBLOCK'])('%s：被人握著', async (code) => {
    await expect(acquireSessionLease(join(dir, 'x.lock'), 'x', failing(code))).rejects.toThrow(
      SessionAlreadyOwnedError,
    );
  });

  /** 一個什麼都吞成「退到不鎖」的分類，會讓權限問題悄悄關掉整道租約。 */
  it.each(['EACCES', 'EIO'])('%s：原樣往外拋，不退', async (code) => {
    await expect(
      acquireSessionLease(join(dir, 'x.lock'), 'x', failing(code)),
    ).rejects.toMatchObject({ code });
  });
});

describe('這個平台拿不到鎖', () => {
  it('照常寫，而且一個後端只講一次', async () => {
    const warnings: string[] = [];
    const store = openJsonlSessionStore({
      directory: dir,
      warn: (message) => void warnings.push(message),
      lock: failing('ERR_FLOCK_UNAVAILABLE'),
    });
    const root = store.create(header('cli'));
    const sub = store.create(header('cli/run-1'));
    await root.append([event(0)]);
    await sub.append([event(0)]);
    await root.close();
    await sub.close();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('拿不到寫租約');
    const back = await openJsonlSessionStore({ directory: dir }).resume('cli');
    expect(back.events).toHaveLength(1);
    await back.stored.close();
  });
});
