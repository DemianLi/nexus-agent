/**
 * 補標交件匣的心跳（#4301）：serve 重寫心跳的途中，命令列讀到的仍是完整的 pid，不把在收件的 serve 當成不在。
 *
 * 部分 mock `node:fs/promises`，只攔目標是 `serve.alive` 的寫入，把「寫到一半」停住，讓命令列確定落在那段時間裡讀；
 * 其他路徑原樣透傳。mock 整檔生效，所以不放進 `label-backfill-spool.test.ts`。
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { SessionStore } from '@nexus/core';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { HARNESS_HOME_ENV } from '../harness-home.js';
import { runLabelBackfillCli } from '../label-backfill-cli.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import {
  BACKFILL_ALIVE_FILE,
  LABEL_BACKFILL_DIR,
  startBackfillSpool,
} from './label-backfill-spool.js';

const pause = vi.hoisted(() => {
  const state = {
    /** 還要放過幾次心跳才停住；負的是不停。 */
    skip: -1,
    reached: undefined as (() => void) | undefined,
    gate: Promise.resolve(),
    release: () => undefined as void,
  };
  return {
    state,
    /** 放過 `skip` 次心跳，下一次寫到一半停住；回傳停住時 resolve 的 promise。 */
    arm(skip: number): Promise<void> {
      state.skip = skip;
      state.gate = new Promise<void>((resolve) => {
        state.release = resolve;
      });
      return new Promise<void>((resolve) => {
        state.reached = resolve;
      });
    },
    /** 是心跳就看要不要停：要停回 true。 */
    hit(path: unknown): boolean {
      if (typeof path !== 'string' || !path.endsWith('serve.alive') || state.skip < 0) return false;
      if (state.skip > 0) {
        state.skip -= 1;
        return false;
      }
      state.skip = -1;
      return true;
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    // 直接重寫的寫法：跟 `writeFile` 一樣先截斷再寫，停在截斷之後。
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (!pause.hit(args[0])) return actual.writeFile(...args);
      await actual.writeFile(args[0], '');
      pause.state.reached?.();
      await pause.state.gate;
      return actual.writeFile(...args);
    },
    // 寫暫存再改名的寫法：停在改名之前，暫存檔已經寫好、正式檔還是上一版。
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (!pause.hit(args[1])) return actual.rename(...args);
      pause.state.reached?.();
      await pause.state.gate;
      return actual.rename(...args);
    },
  };
});

const { tempDir } = useTempDirs();
const POLL_MS = 20;

const EMPTY_STORE = {
  list: async () => ({ sessions: [], unreadable: [] }),
  open: async () => {
    throw new Error('不該讀');
  },
} as unknown as SessionStore;

async function serve(home: string) {
  const warnings: string[] = [];
  const stop = await startBackfillSpool({
    home,
    store: EMPTY_STORE,
    writer: {
      correct: () => Promise.reject(new Error('不該更正')),
      backfill: () => Promise.reject(new Error('不該補')),
    },
    audit: { record: async () => undefined, close: async () => undefined },
    warn: (line) => void warnings.push(line),
    pollMs: POLL_MS,
  });
  const halt = async (): Promise<void> => {
    pause.state.skip = -1;
    pause.state.release();
    await stop();
  };
  onTestFinished(halt);
  return { warnings, halt };
}

describe('交件匣的心跳', () => {
  it('serve 在收件、心跳重寫到一半：命令列照樣看得到 serve 在', async () => {
    const home = tempDir('nx-backfill-');
    await serve(home);
    // 第一次心跳在 startBackfillSpool 回來前寫完；停住的是之後某一輪的重寫。
    await pause.arm(0);
    const err: string[] = [];
    let done = false;
    const run = runLabelBackfillCli({
      argv: ['--from', '1970-01-01', '--to', '1970-01-02', '--dry-run', '--timeout-ms', '10000'],
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: () => undefined, error: (line) => void err.push(line) },
      pollMs: 2000,
    }).finally(() => {
      done = true;
    });
    // 命令列過了開頭的存活檢查才會交件；交出去（或已經結束）之後才讓心跳寫完，好讓 scan 接著做。
    const dir = join(home, LABEL_BACKFILL_DIR);
    while (
      !done &&
      !(await readdir(dir)).some((name) => /\.(request|running|result)\.json$/u.test(name))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    pause.state.release();
    const code = await run;
    expect(err).toEqual([]);
    expect(code).toBe(0);
  });

  it('交件匣裡的 `.<uuid>.tmp`（寫到一半的心跳或請求）serve 不撿、不動', async () => {
    const home = tempDir('nx-backfill-');
    const dir = join(home, LABEL_BACKFILL_DIR);
    const { warnings, halt } = await serve(home);
    const stray = '.00000000-0000-4000-8000-000000000000.tmp';
    const request = JSON.stringify({ from: 0, to: 1, dryRun: true });
    await writeFile(join(dir, stray), request);
    // 等它掃過幾輪：心跳每輪重寫，看到第 3 次重寫時至少掃過 2 輪。
    await pause.arm(2);
    // 停止收件會等手上的心跳與掃描做完、撤掉心跳，剩下的就是 serve 沒動的。
    await halt();
    expect(await readdir(dir)).toEqual([stray]);
    expect(await readFile(join(dir, stray), 'utf8')).toBe(request);
    expect(warnings).toEqual([]);
  });
});
