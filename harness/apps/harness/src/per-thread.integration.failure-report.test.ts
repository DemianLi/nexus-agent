/**
 * per-thread 測試失敗時印什麼（`per-thread-failure-report.fixture.ts`）：另起一個 vitest 跑 `per-thread-failure-probe.fixture.ts`，
 * 看它真的印出來的東西。遮蔽的規則不用監督行程，見 `per-thread-failure-report.test.ts`。
 */

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { SUPERVISOR } from './per-thread.fixture.js';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 跑名字對得上的案例，回結束碼與全部輸出。`include` 換成那一支案例檔，`globalSetup` 就認不出它是 per-thread 整合測試，不會重編 `lib/`。 */
function runProbe(name: string): Promise<{ code: number; output: string }> {
  const script = `
    import { startVitest } from 'vitest/node';
    const vitest = await startVitest('test', [], {
      watch: false,
      include: ['src/per-thread-failure-probe.fixture.ts'],
      testNamePattern: ${JSON.stringify(name)},
      reporters: ['default'],
    });
    await vitest.close();
  `;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')),
  );
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--input-type=module', '--eval', script],
      { cwd: PACKAGE_ROOT, env: { ...env, NO_COLOR: '1' }, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : Number(error.code), output: stdout + stderr }),
    );
  });
}

const times = (text: string, part: string): number => text.split(part).length - 1;

describe.skipIf(SUPERVISOR === undefined)('per-thread：測試失敗時印日誌與稽核檔', () => {
  it('同一檔幾條失敗：各印自己的日誌與稽核檔一次，憑證遮掉；憑證檔解不開的那條不印', async () => {
    const { code, output } = await runProbe('probe-failing');
    expect(code).toBe(1);
    expect(output).toMatch(/Tests +3 failed/u);
    expect(times(output, 'probe-log-line [redacted] [redacted]')).toBe(1);
    expect(times(output, '{"event":"probe-audit-line","value":"[redacted]"}')).toBe(1);
    expect(times(output, 'probe-next-line')).toBe(1);
    // 第一條重啟過一次：兩台各印自己的日誌，稽核檔是同一份；第二條一台、一份。
    expect(times(output, '── 第 1 台 serve 的日誌尾段 ──')).toBe(2);
    expect(times(output, '── 第 2 台 serve 的日誌尾段 ──')).toBe(1);
    expect(times(output, '── 監督行程的稽核檔 ──')).toBe(2);
    // 停下來之後監督行程才寫的那幾行也在。
    expect(times(output, '"role":"front"')).toBe(3);
    expect(output).not.toContain('probe-managed-4411');
    expect(output).not.toContain('serve-test-password-0001');
    expect(times(output, '憑證檔解不開')).toBe(1);
    expect(output).not.toContain('probe-broken-line');
  }, 120_000);

  it('通過的那條：什麼都不多印', async () => {
    const { code, output } = await runProbe('probe-passing');
    expect(code).toBe(0);
    expect(output).toMatch(/Tests +1 passed/u);
    expect(output).not.toContain('probe-log-line');
    expect(output).not.toContain('probe-audit-line');
    expect(output).not.toContain('稽核檔');
  }, 120_000);
});
