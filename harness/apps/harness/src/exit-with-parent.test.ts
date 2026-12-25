/** 測試中間行程的預載 `exit-with-parent.mjs`：父行程不在了就結束，在的時候不插手。 */

import { spawn, type ChildProcess } from 'node:child_process';

import { isAlive, signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { afterEach, describe, expect, it } from 'vitest';

import { exitWithParentArgv } from './exit-with-parent.fixture.js';

const PRELOAD = new URL('./exit-with-parent.mjs', import.meta.url).href;
const HANG = 'setInterval(() => {}, 1000)';

const children: ChildProcess[] = [];
const strays: number[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const pid of strays.splice(0)) signalPid(pid, 'SIGKILL');
});

function node(args: readonly string[]): { child: ChildProcess; exited: Promise<number | null> } {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  return { child, exited: new Promise((resolve) => child.once('exit', resolve)) };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('exit-with-parent.mjs', () => {
  it('啟動時父行程就已經不是那一個：以 1 結束', async () => {
    const { exited } = node(['--import', `${PRELOAD}?parent=999999999`, '-e', HANG]);
    expect(await exited).toBe(1);
  }, 20_000);

  it('父行程還在：不結束', async () => {
    const { child } = node([...exitWithParentArgv(), '-e', `console.log('up'); ${HANG}`]);
    await new Promise((resolve) => child.stdout!.once('data', resolve));
    await sleep(1_200);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  }, 20_000);

  it('跑完就結束的子行程照樣自己結束：監看的計時器不擋事件圈', async () => {
    const { exited } = node([...exitWithParentArgv(), '-e', '']);
    expect(await exited).toBe(0);
  }, 20_000);

  it('跑到一半父行程被 SIGKILL：跟著結束', async () => {
    // 中間的父行程起一個帶預載的孫行程；孫行程起好才印自己的 pid。
    const grandchild = `console.log(process.pid); ${HANG}`;
    const parent = `
      const { spawn } = require('node:child_process');
      spawn(process.execPath, ['--import', ${JSON.stringify(PRELOAD)} + '?parent=' + process.pid, '-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'inherit', 'inherit'] });
      ${HANG};
    `;
    const { child } = node(['-e', parent]);
    const pid = await new Promise<number>((resolve) =>
      child.stdout!.once('data', (chunk: Buffer) => resolve(Number(chunk.toString()))),
    );
    strays.push(pid);
    expect(isAlive(pid)).toBe(true);
    child.kill('SIGKILL');
    await expect.poll(() => isAlive(pid), { timeout: 5_000, interval: 50 }).toBe(false);
  }, 20_000);
});
