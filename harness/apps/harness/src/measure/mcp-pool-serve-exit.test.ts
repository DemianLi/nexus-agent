import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { watchServeExit } from './mcp-pool-serve-exit.js';
import type { ServeExit } from './mcp-pool-serve-exit.js';

describe('watchServeExit', () => {
  it('serve 已結束而孫行程還占著 stderr 時呼叫端才放進 stopping，仍記成非預期結束', async () => {
    const p = spawn(
      process.execPath,
      [
        '-e',
        "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: ['ignore', 'ignore', 'inherit'] }).unref(); process.exit(0)",
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    p.stdout.resume();
    p.stderr.resume();
    let closed = false;
    p.once('close', () => {
      closed = true;
    });
    const close = new Promise((resolve) => p.once('close', resolve));
    const stopping = new Set<ChildProcess>();
    const recorded: ServeExit[] = [];
    watchServeExit(
      p,
      stopping,
      { arm: 'single', round: 2 },
      () => '0.1 0.2 0.3',
      (ev) => recorded.push(ev),
    );
    await new Promise((resolve) => p.once('exit', resolve));
    expect(closed).toBe(false);
    stopping.add(p);
    await close;
    expect(recorded).toEqual([
      {
        arm: 'single',
        round: 2,
        code: 0,
        signal: null,
        at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u) as string,
        loadavg: '0.1 0.2 0.3',
      },
    ]);
  });
});
