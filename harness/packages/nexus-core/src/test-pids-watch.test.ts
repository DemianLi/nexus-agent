/** 假執行檔的看守行 `exitWhenGoneSource`：看著的行程在就掛著，不在就結束。 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

import { afterEach, describe, expect, it } from 'vitest';

import { exitWhenGoneSource } from './test-pids.fixture.js';

const spawned: ChildProcess[] = [];
afterEach(() => {
  for (const child of spawned.splice(0)) child.kill('SIGKILL');
});

/** 直接子行程：結束了由 Node 收屍，不會停在殭屍。 */
function node(code: string): ChildProcess {
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  spawned.push(child);
  return child;
}

describe('exitWhenGoneSource', () => {
  it('看著的行程還在：掛著不結束', async () => {
    // 看 vitest 主行程：它活著、又不是這個子行程的父行程；主行程被殺時這個子行程也跟著走。
    const child = node(exitWhenGoneSource(process.ppid));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect([child.exitCode, child.signalCode]).toEqual([null, null]);
  });

  it('看著的行程不在了：以 1 結束', async () => {
    const gone = node('');
    await once(gone, 'exit');
    const child = node(exitWhenGoneSource(gone.pid!));
    const [code] = (await once(child, 'exit', { signal: AbortSignal.timeout(4000) })) as [number];
    expect(code).toBe(1);
  });

  it.each([0, 1, -1])('pid 是 %s：丟錯，不產生程式', (pid) => {
    expect(() => exitWhenGoneSource(pid)).toThrow(RangeError);
  });
});
