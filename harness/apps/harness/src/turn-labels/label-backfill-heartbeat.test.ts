import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { SessionStore } from '@nexus/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HARNESS_HOME_ENV } from '../harness-home.js';
import { runLabelBackfillCli } from '../label-backfill-cli.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { LABEL_BACKFILL_DIR, startBackfillSpool } from './label-backfill-spool.js';

const heartbeatPause = vi.hoisted(() => {
  const state = {
    armed: false,
    holdLater: false,
    holding: false,
    gate: Promise.resolve(),
    openGate: () => undefined as void,
    reached: () => undefined as void,
    finished: () => undefined as void,
  };
  const settled = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve = (): void => undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  return {
    pauseNextHeartbeatWrite(options: { holdLater?: boolean } = {}): {
      reached: Promise<void>;
      finished: Promise<void>;
    } {
      const gate = settled();
      const reached = settled();
      const finished = settled();
      Object.assign(state, {
        armed: true,
        holdLater: options.holdLater === true,
        holding: false,
        gate: gate.promise,
        openGate: gate.resolve,
        reached: reached.resolve,
        finished: finished.resolve,
      });
      return { reached: reached.promise, finished: finished.promise };
    },
    decide(path: unknown): 'pass' | 'pause' | 'hold' {
      if (typeof path !== 'string' || !path.endsWith('serve.alive')) return 'pass';
      if (state.armed) {
        state.armed = false;
        state.holding = true;
        return 'pause';
      }
      return state.holding && state.holdLater ? 'hold' : 'pass';
    },
    state,
    release(): void {
      state.armed = false;
      state.holding = false;
      state.openGate();
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async function pauseAfterTruncate(...args: Parameters<typeof actual.writeFile>) {
      const decision = heartbeatPause.decide(args[0]);
      if (decision === 'pass') return actual.writeFile(...args);
      if (decision === 'pause') {
        await actual.writeFile(args[0], '');
        heartbeatPause.state.reached();
      }
      await heartbeatPause.state.gate;
      await actual.writeFile(...args);
      if (decision === 'pause') heartbeatPause.state.finished();
    },
    rename: async function pauseBeforeRename(...args: Parameters<typeof actual.rename>) {
      const decision = heartbeatPause.decide(args[1]);
      if (decision === 'pass') return actual.rename(...args);
      if (decision === 'pause') heartbeatPause.state.reached();
      await heartbeatPause.state.gate;
      await actual.rename(...args);
      if (decision === 'pause') heartbeatPause.state.finished();
    },
  };
});

// 還沒停止收件的 serve 的 home。收暫存目錄時它還在，心跳可能正寫進那個目錄，`rmSync` 刪到一半又被寫入就是 ENOTEMPTY：
// 不等碰上那一刻，收目錄時 serve 還在就當場紅。
const liveHomes = vi.hoisted(() => new Set<string>());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>): void => {
      if (liveHomes.has(String(args[0]))) {
        throw new Error(`收暫存目錄時 serve 還在收件：${String(args[0])}`);
      }
      actual.rmSync(...args);
    },
  };
});

const { tempDir } = useTempDirs();
// 註冊在 `useTempDirs()` 之後，比它的 afterEach 先跑：這個案例起的 serve 都停完，才收它們的 home。
const started: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((halt) => halt()));
});
const POLL_MS = 20;

const EMPTY_STORE = {
  list: async () => ({ sessions: [], unreadable: [] }),
  open: async () => {
    throw new Error('不該讀');
  },
} as unknown as SessionStore;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function serve(home: string, store: SessionStore = EMPTY_STORE) {
  const warnings: string[] = [];
  const stop = await startBackfillSpool({
    home,
    store,
    writer: {
      correct: () => Promise.reject(new Error('不該更正')),
      backfill: () => Promise.reject(new Error('不該補')),
    },
    audit: { record: async () => undefined, close: async () => undefined },
    warn: (line) => void warnings.push(line),
    pollMs: POLL_MS,
  });
  liveHomes.add(home);
  const stopped = async (): Promise<void> => {
    await stop();
    liveHomes.delete(home);
  };
  const halt = async (): Promise<void> => {
    heartbeatPause.release();
    await stopped();
  };
  started.push(halt);
  return { warnings, halt, stop: stopped };
}

describe('交件匣的心跳', () => {
  it('serve 在收件、心跳重寫到一半：命令列照樣看得到 serve 在', async () => {
    const home = tempDir('nx-backfill-');
    await serve(home);
    await heartbeatPause.pauseNextHeartbeatWrite({ holdLater: true }).reached;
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
    heartbeatPause.release();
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

  it('掃描還在做時較早的心跳還沒寫完就停止收件：停下之後心跳檔不會再出現，也不留暫存檔', async () => {
    const home = tempDir('nx-backfill-');
    const dir = join(home, LABEL_BACKFILL_DIR);
    let openListing = (): void => undefined;
    const listing = new Promise<void>((resolve) => {
      openListing = resolve;
    });
    const slowStore = {
      ...EMPTY_STORE,
      list: async () => {
        await listing;
        return EMPTY_STORE.list();
      },
    } as unknown as SessionStore;
    const { stop } = await serve(home, slowStore);
    await writeFile(join(dir, 'x.request.json'), JSON.stringify({ from: 0, to: 1, dryRun: true }));
    await until(async () => (await readdir(dir)).includes('x.running.json'));
    const { reached, finished } = heartbeatPause.pauseNextHeartbeatWrite();
    await reached;
    await sleep(POLL_MS * 5);
    const stopping = stop();
    openListing();
    await Promise.race([stopping, sleep(500)]);
    heartbeatPause.release();
    await Promise.all([stopping, finished]);
    expect(await readdir(dir)).toEqual(['x.result.json']);
  });
});
