/**
 * `per-thread.integration.failure-report.test.ts` 另起一個 vitest 跑的案例：一條過，其餘故意失敗。
 * 檔名不是 `.test.ts`，平常選不到它。
 */

import { rmSync } from 'node:fs';
import { appendFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { expect, it } from 'vitest';

import { CREDENTIALS_FILE } from './credentials.js';
import { SERVE_TEST_PASSWORD } from './fixtures.js';
import { usePerThread } from './per-thread.fixture.js';
import { SUPERVISOR_AUDIT_FILE } from './process-launcher.js';

const { start, loginTo } = usePerThread();
const TURNS = [{ content: '好' }];

// 把憑證檔的值、登入密碼與 cookie 弄進 serve 日誌與稽核檔，再用同一個 home 重啟一次。
it.each(['probe-passing', 'probe-failing-leaky'])(
  '%s',
  async (name) => {
    const running = await start(
      TURNS,
      '',
      (home) =>
        writeFile(
          join(home, CREDENTIALS_FILE),
          'version: 1\nrefs:\n  NEXUS_TEST_LEAK: probe-managed-4411\n',
          { mode: 0o600 },
        ),
      [],
      { beforeSupervisor: `echo 'probe-log-line probe-managed-4411 ${SERVE_TEST_PASSWORD}' >&2` },
    );
    const cookie = await loginTo(await running.loginUrl(1));
    const value = cookie.slice(cookie.indexOf('=') + 1);
    await appendFile(
      join(running.home, SUPERVISOR_AUDIT_FILE),
      `${JSON.stringify({ event: 'probe-audit-line', value })}\n`,
    );
    const exited = new Promise((resolve) => running.child.once('exit', resolve));
    running.child.kill('SIGTERM');
    await exited;
    const again = await start(TURNS, '', undefined, [], { dir: dirname(dirname(running.home)) });
    // 比夾具收尾時掛的那個早登記，所以先跑：憑證檔的值要在停行程之前就讀好。
    again.child.once('exit', () => rmSync(join(again.home, CREDENTIALS_FILE)));
    await again.loginUrl(1);
    expect(name).toBe('probe-passing');
  },
  60_000,
);

it('probe-failing-next', async () => {
  const running = await start(TURNS, '', undefined, [], {
    beforeSupervisor: "echo 'probe-next-line' >&2",
  });
  await running.loginUrl(1);
  expect.unreachable();
}, 60_000);

it('probe-failing-broken-credentials', async () => {
  const running = await start(TURNS, '', undefined, [], {
    beforeSupervisor: "echo 'probe-broken-line' >&2",
  });
  await running.loginUrl(1);
  await writeFile(join(running.home, CREDENTIALS_FILE), 'refs: [broken\n', { mode: 0o600 });
  expect.unreachable();
}, 60_000);
