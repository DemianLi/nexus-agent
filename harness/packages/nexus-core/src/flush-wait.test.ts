/**
 * `waitForFlush` 與 `flushCheckpoint` 的每個分支（[#4408](https://github.com/DemianLi/nexus-agent/issues/4408)）。
 * 四個等待點經產品路徑的行為在 `harness/apps/harness` 的 `session-flush-stall.test.ts`。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SESSION_FLUSH_DEADLINE_MS,
  SessionFlushDeadlineError,
  waitForFlush,
} from './flush-wait.js';
import { flushCheckpoint } from './session-checkpoint-policy.js';
import type { CheckpointSessions } from './session-checkpoint-policy.js';
import { loadPlugins } from './load.js';
import { SessionRegistry } from './session-registry.js';

const hung = () => new Promise<void>(() => undefined);
const stuck: CheckpointSessions = {
  forCall: () => ({ kind: 'unbound' }) as never,
  flush: hung,
};
const log = () => new SessionRegistry('thread-a').root;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('waitForFlush', () => {
  it('落盤了回 flushed，失敗原樣往外拋', async () => {
    await expect(waitForFlush(Promise.resolve(), undefined)).resolves.toBe('flushed');
    const failure = new Error('磁碟滿了');
    await expect(waitForFlush(Promise.reject(failure), undefined)).rejects.toBe(failure);
  });

  it('失敗值不是 Error 也原樣往外拋', async () => {
    const failure = { code: 'EIO' };
    const flush = Promise.resolve().then(() => {
      throw failure;
    });
    await expect(waitForFlush(flush, undefined)).rejects.toBe(failure);
  });

  it('停止先到回 aborted：已經舉起的與之後舉起的都算', async () => {
    await expect(waitForFlush(hung(), AbortSignal.abort())).resolves.toBe('aborted');
    const controller = new AbortController();
    const waiting = waitForFlush(hung(), controller.signal);
    controller.abort();
    await expect(waiting).resolves.toBe('aborted');
  });

  it('停止已經舉起、flush 不必等：照算 flushed', async () => {
    await expect(waitForFlush(Promise.resolve(), AbortSignal.abort())).resolves.toBe('flushed');
    const controller = new AbortController();
    const waiting = waitForFlush(
      Promise.resolve()
        .then(() => undefined)
        .then(() => undefined),
      controller.signal,
    );
    controller.abort();
    await expect(waiting).resolves.toBe('flushed');
  });

  it('放棄之後才失敗的 flush 有人接著', async () => {
    let fail: (error: Error) => void = () => undefined;
    const flush = new Promise<void>((_resolve, reject) => (fail = reject));
    await expect(waitForFlush(flush, AbortSignal.abort())).resolves.toBe('aborted');
    fail(new Error('磁碟滿了'));
    // 沒接住的話 vitest 會把它記成這個檔的錯。
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('期限前一毫秒還在等，到點拋 SessionFlushDeadlineError', async () => {
    vi.useFakeTimers();
    let settled = false;
    const waiting = waitForFlush(hung(), undefined);
    const outcome = expect(waiting).rejects.toBeInstanceOf(SessionFlushDeadlineError);
    void waiting.catch(() => (settled = true));
    await vi.advanceTimersByTimeAsync(SESSION_FLUSH_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
  });
});

describe('flushCheckpoint 的伺服器日誌', () => {
  async function expire(sessions: CheckpointSessions): Promise<void> {
    vi.useFakeTimers();
    const outcome = expect(flushCheckpoint(sessions, log(), undefined)).rejects.toBeInstanceOf(
      SessionFlushDeadlineError,
    );
    await vi.advanceTimersByTimeAsync(SESSION_FLUSH_DEADLINE_MS);
    await outcome;
  }

  it('到期交給 sessions.warn 一行，指名會話', async () => {
    const lines: string[] = [];
    await expire({ ...stuck, warn: (_log, line) => lines.push(line) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('thread-a');
  });

  it('沒給 warn 就走 console.warn', async () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expire(stuck);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('flush 自己失敗不記這一行', async () => {
    const lines: string[] = [];
    const sessions: CheckpointSessions = {
      ...stuck,
      flush: () => Promise.reject(new Error('磁碟滿了')),
      warn: (_log, line) => lines.push(line),
    };
    await expect(flushCheckpoint(sessions, log(), undefined)).rejects.toThrow();
    expect(lines).toEqual([]);
  });

  it('`sessions.warn` 只交給擁有那一份的註冊表', async () => {
    const { registry } = await loadPlugins([]);
    const lines: Record<'a' | 'b', string[]> = { a: [], b: [] };
    const a = new SessionRegistry('a', { warn: (line) => lines.a.push(line) });
    const b = new SessionRegistry('b', { warn: (line) => lines.b.push(line) });
    registry.sessions.bind(a);
    registry.sessions.bind(b);
    registry.sessions.warn(b.root, '一行');
    expect(lines).toEqual({ a: [], b: ['一行'] });
  });

  it('註冊表給了 warn 就用它，沒給走 console.warn', () => {
    const lines: string[] = [];
    new SessionRegistry('a', { warn: (line) => lines.push(line) }).warn('一行');
    expect(lines).toEqual(['一行']);
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    new SessionRegistry('b').warn('另一行');
    expect(spy).toHaveBeenCalledWith('另一行');
  });
});
