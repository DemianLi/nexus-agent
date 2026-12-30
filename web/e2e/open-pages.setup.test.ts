import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium, errors, type Browser } from 'playwright-core';
import { afterEach, describe, expect, test, vi } from 'vitest';

type Launch = typeof chromium.launch;

const real: Launch = chromium.launch.bind(chromium);
let underneath: Launch = real;
chromium.launch = (options) => underneath(options);
// 要在換好底下的 launch 之後才載入：它包的是載入當下的那一個。
await import('./open-pages.setup');

const browser = { contexts: () => [] } as unknown as Browser;

/** 照 Playwright 的行為：過了呼叫端給的逾時才丟 `TimeoutError`，沒給就一直不回來。 */
const hang =
  (pid: number): Launch =>
  (options) =>
    new Promise((_, reject) => {
      if (options?.timeout === undefined) return;
      setTimeout(() => {
        reject(
          new errors.TimeoutError(`Timeout exceeded.\nCall log:\n  - <launched> pid=${pid}\n`),
        );
      }, options.timeout);
    });

afterEach(() => {
  underneath = real;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fake(...attempts: Launch[]) {
  vi.useFakeTimers();
  const launch = vi.fn<Launch>();
  for (const attempt of attempts) launch.mockImplementationOnce(attempt);
  underneath = launch;
  return {
    launch,
    // pid 是假的，不能真的送訊號。
    kill: vi.spyOn(process, 'kill').mockReturnValue(true),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  };
}

/** e2e 的 `hookTimeout`：launch 要在這之內有結果。 */
async function withinHook(launched: Promise<Browser>): Promise<PromiseSettledResult<Browser>> {
  const settled = Promise.allSettled([launched]);
  await vi.advanceTimersByTimeAsync(119_000);
  const result = await Promise.race([settled, Promise.resolve(undefined)]);
  if (result === undefined) throw new Error('hookTimeout 內沒有結果');
  return result[0];
}

describe('Chrome 啟動卡住', () => {
  test('第一次不回來：收掉那一組、印一行、重開一次', async () => {
    const { launch, kill, warn } = fake(hang(111), async () => browser);
    const result = await withinHook(chromium.launch({ headless: true }));
    expect(result).toEqual({ status: 'fulfilled', value: browser });
    expect(launch).toHaveBeenCalledTimes(2);
    expect(kill.mock.calls).toEqual([[-111, 'SIGKILL']]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('重開');
  });

  test('兩次都不回來：講明 Chrome 沒起來，不開第三次', async () => {
    const { launch, kill } = fake(hang(111), hang(222), async () => browser);
    const result = await withinHook(chromium.launch({ headless: true }));
    expect(result.status).toBe('rejected');
    expect((result as PromiseRejectedResult).reason.message).toContain('Chrome 沒起來');
    expect(launch).toHaveBeenCalledTimes(2);
    expect(kill.mock.calls).toEqual([
      [-111, 'SIGKILL'],
      [-222, 'SIGKILL'],
    ]);
  });

  test.each([
    ['不是逾時', new Error('Failed to launch the browser process.')],
    ['逾時但沒有起過行程', new errors.TimeoutError('Timeout exceeded.')],
  ])('重開那次%s：原樣丟出，不開第三次', async (_, error) => {
    const { launch } = fake(hang(111), () => Promise.reject(error));
    const result = await withinHook(chromium.launch({ headless: true }));
    expect(result).toEqual({ status: 'rejected', reason: error });
    expect(launch).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['不是逾時（例如找不到 Chrome）', new Error('Chromium distribution is not found')],
    ['起過行程但不是逾時', new Error('Failed to launch.\nCall log:\n  - <launched> pid=111\n')],
    ['逾時但沒有起過行程', new errors.TimeoutError('Timeout exceeded.')],
  ])('%s：原樣丟出，不重開', async (_, error) => {
    const { launch, kill, warn } = fake(
      () => Promise.reject(error),
      async () => browser,
    );
    const result = await withinHook(chromium.launch({ headless: true }));
    expect(result).toEqual({ status: 'rejected', reason: error });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  test.each([
    ['ESRCH', 2],
    ['EPERM', 1],
  ])('收行程時 kill 丟 %s：只有行程已經不在才照常重開', async (code, attempts) => {
    const { launch, kill } = fake(hang(111), async () => browser);
    const failure = Object.assign(new Error(code), { code });
    kill.mockImplementation(() => {
      throw failure;
    });
    const result = await withinHook(chromium.launch({ headless: true }));
    expect(result).toEqual(
      code === 'ESRCH'
        ? { status: 'fulfilled', value: browser }
        : { status: 'rejected', reason: failure },
    );
    expect(launch).toHaveBeenCalledTimes(attempts);
  });

  test('真的行程卡住：兩次起的整組行程一個不留', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'hung-chrome-'));
    const executablePath = path.join(dir, 'chrome');
    const pids = path.join(dir, 'pids');
    // 起一個子行程之後把自己這一組全部暫停。
    await writeFile(
      executablePath,
      `#!/bin/sh\nsleep 600 &\necho $$ >> '${pids}'\nkill -STOP 0\n`,
      {
        mode: 0o755,
      },
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(chromium.launch({ executablePath, timeout: 3_000 })).rejects.toThrow(
        'Chrome 沒起來',
      );
      expect(warn).toHaveBeenCalledTimes(1);
      const groups = (await readFile(pids, 'utf8')).trim().split('\n').map(Number);
      expect(groups).toHaveLength(2);
      for (const group of groups) {
        await expect.poll(() => alive(group), { timeout: 5_000 }).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/** 那一組行程還有沒有任何一個在。 */
function alive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}
