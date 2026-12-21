import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { SessionStore } from '@nexus/core';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { HARNESS_HOME_ENV } from '../harness-home.js';
import { runLabelBackfillCli } from '../label-backfill-cli.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { LABEL_BACKFILL_DIR, startBackfillSpool } from './label-backfill-spool.js';

const heartbeatPause = vi.hoisted(() => {
  const state = {
    beatsToLetThrough: undefined as number | undefined,
    reached: () => undefined as void,
    gate: Promise.resolve(),
    release: () => undefined as void,
  };
  return {
    state,
    pauseNextHeartbeatWrite(): Promise<void> {
      state.beatsToLetThrough = 0;
      state.gate = new Promise<void>((resolve) => {
        state.release = resolve;
      });
      return new Promise<void>((resolve) => {
        state.reached = resolve;
      });
    },
    shouldPause(path: unknown): boolean {
      if (typeof path !== 'string' || !path.endsWith('serve.alive')) return false;
      if (state.beatsToLetThrough === undefined) return false;
      state.beatsToLetThrough = undefined;
      return true;
    },
    stop(): void {
      state.beatsToLetThrough = undefined;
      state.release();
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async function pauseAfterTruncate(...args: Parameters<typeof actual.writeFile>) {
      if (!heartbeatPause.shouldPause(args[0])) return actual.writeFile(...args);
      await actual.writeFile(args[0], '');
      heartbeatPause.state.reached();
      await heartbeatPause.state.gate;
      return actual.writeFile(...args);
    },
    rename: async function pauseBeforeRename(...args: Parameters<typeof actual.rename>) {
      if (!heartbeatPause.shouldPause(args[1])) return actual.rename(...args);
      heartbeatPause.state.reached();
      await heartbeatPause.state.gate;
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

async function until(predicate: () => Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await predicate()) && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function untilSubmittedOrDone(dir: string, done: () => boolean): Promise<void> {
  const submitted = async (): Promise<boolean> =>
    (await readdir(dir)).some((name) => /\.(request|running|result)\.json$/u.test(name));
  while (!done() && !(await submitted())) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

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
    heartbeatPause.stop();
    await stop();
  };
  onTestFinished(halt);
  return { warnings, halt };
}

describe('交件匣的心跳', () => {
  it('serve 在收件、心跳重寫到一半：命令列照樣看得到 serve 在', async () => {
    const home = tempDir('nx-backfill-');
    await serve(home);
    await heartbeatPause.pauseNextHeartbeatWrite();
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
    await untilSubmittedOrDone(join(home, LABEL_BACKFILL_DIR), () => done);
    heartbeatPause.state.release();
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
    await writeFile(join(dir, 'x.request.json'), request);
    await until(async () => (await readdir(dir)).includes('x.result.json'));
    await halt();
    expect((await readdir(dir)).sort()).toEqual([stray, 'x.result.json'].sort());
    expect(await readFile(join(dir, stray), 'utf8')).toBe(request);
    expect(warnings).toEqual([]);
  });
});
