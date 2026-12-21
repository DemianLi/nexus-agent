import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { SessionStore } from '@nexus/core';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { HARNESS_HOME_ENV } from '../harness-home.js';
import { runLabelBackfillCli } from '../label-backfill-cli.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { LABEL_BACKFILL_DIR, startBackfillSpool } from './label-backfill-spool.js';

const pause = vi.hoisted(() => {
  const state = {
    skip: -1,
    reached: undefined as (() => void) | undefined,
    gate: Promise.resolve(),
    release: () => undefined as void,
  };
  return {
    state,
    arm(skip: number): Promise<void> {
      state.skip = skip;
      state.gate = new Promise<void>((resolve) => {
        state.release = resolve;
      });
      return new Promise<void>((resolve) => {
        state.reached = resolve;
      });
    },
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
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (!pause.hit(args[0])) return actual.writeFile(...args);
      await actual.writeFile(args[0], '');
      pause.state.reached?.();
      await pause.state.gate;
      return actual.writeFile(...args);
    },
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
    await pause.arm(2);
    await halt();
    expect(await readdir(dir)).toEqual([stray]);
    expect(await readFile(join(dir, stray), 'utf8')).toBe(request);
    expect(warnings).toEqual([]);
  });
});
