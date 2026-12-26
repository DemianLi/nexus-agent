import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

import { startCliPair } from './cli-composition.js';

import {
  COMPOSITION_CLOSE_HOOK_MS,
  compositionRoots,
  requireCompositionBinary,
} from './composition-root.testkit.js';
import { OPTIONAL_ROWS_PATCH } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { createLeafRoot } from './leaf-root.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();
const roots = compositionRoots();

afterEach(() => roots.close(), COMPOSITION_CLOSE_HOOK_MS);

/** `pgrep`、`ps` 查不到任何行程時以 1 結束。 */
function lines(command: string, args: string[]): string[] {
  try {
    return execFileSync(command, args, { encoding: 'utf8' }).split('\n').filter(Boolean);
  } catch (error) {
    const { status, stderr } = error as { status?: number; stderr?: string };
    if (status === 1 && stderr === '') return [];
    throw error;
  }
}

function pairProcesses(): { pid: number; command: string }[] {
  const children = lines('pgrep', ['-P', String(process.pid)]);
  if (children.length === 0) return [];
  return lines('ps', ['-ww', '-o', 'pid=,command=', '-p', children.join(',')]).flatMap((line) => {
    const [, pid, command] = /^\s*(\d+)\s+(.*)$/u.exec(line) ?? [];
    return /nexus-(composition|host)/u.test(command ?? '')
      ? [{ pid: Number(pid), command: command ?? '' }]
      : [];
  });
}

function pairDirs(): string[] {
  return pairProcesses().flatMap(({ command }) => {
    const [, dir] = /--socket (\S*\/nxc-[^/\s]+)\/front\.sock/u.exec(command) ?? [];
    return dir === undefined ? [] : [dir];
  });
}

async function closeErrors(own: ReturnType<typeof compositionRoots>): Promise<string[]> {
  const error: unknown = await own.close().then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AggregateError);
  return (error as AggregateError).errors.map((one: Error) => one.message);
}

describe('組合模式的測試根', () => {
  it('v2 的列經橋掛上', async () => {
    const root = await roots.open();
    const env = { [HARNESS_HOME_ENV]: temps.tempDir('nexus-composition-root-', { mode: 0o700 }) };
    const loaded = await loadDefaultPlugins(
      { env, patches: [OPTIONAL_ROWS_PATCH], warn: () => {} },
      { tree: root.tree },
    );
    expect(loaded.dropped).toEqual([]);
    expect(root.tree.kernelTools('goal')).toContain('create_goal');
  }, 60_000);

  it('收根出錯時 close 拋出來，其餘的根與行程照樣收', async () => {
    const own = compositionRoots();
    await own.open();
    // close 從後開的收起：出錯的是先收的這一個。
    const root = await own.open();
    const dispose = root.dispose.bind(root);
    vi.spyOn(root, 'dispose').mockImplementation(async () => {
      await dispose();
      throw new Error('卸根壞了');
    });
    expect(await closeErrors(own)).toEqual(['卸根壞了']);
    expect(pairProcesses()).toEqual([]);
  }, 60_000);

  it('沒有錯誤時 close 正常結束', async () => {
    const own = compositionRoots();
    await own.open();
    await expect(own.close()).resolves.toBeUndefined();
  }, 60_000);

  it('close 之後那一對的行程結束、暫存目錄不在，而且收完一對才卸根', async () => {
    const own = compositionRoots();
    const root = await own.open();
    const dirs = pairDirs();
    expect(pairProcesses()).toHaveLength(2);
    expect(dirs).toHaveLength(1);
    const dispose = root.dispose.bind(root);
    const leftAtDispose: number[] = [];
    vi.spyOn(root, 'dispose').mockImplementation(async () => {
      leftAtDispose.push(pairProcesses().length);
      await dispose();
    });
    await own.close();
    expect(leftAtDispose).toEqual([0]);
    expect(pairProcesses()).toEqual([]);
    expect(dirs.filter((dir) => existsSync(dir))).toEqual([]);
  }, 60_000);

  it('開過兩個根，close 把兩對都收掉、兩個根都卸，再 close 一次不重收', async () => {
    const own = compositionRoots();
    const disposed = [await own.open(), await own.open()].map((root) => vi.spyOn(root, 'dispose'));
    expect(pairProcesses()).toHaveLength(4);
    await own.close();
    expect(pairProcesses()).toEqual([]);
    await own.close();
    expect(disposed.map((spy) => spy.mock.calls.length)).toEqual([1, 1]);
  }, 60_000);

  it('組合行程中途結束，拋出橋斷了', async () => {
    const thrown: unknown[] = [];
    const own = compositionRoots({
      start: (options) =>
        startCliPair({
          ...options,
          exit: (code) => {
            try {
              return options.exit(code);
            } catch (error) {
              thrown.push(error);
              return undefined;
            }
          },
        }),
    });
    await own.open();
    const composition = pairProcesses().find(({ command }) =>
      command.includes('nexus-composition '),
    );
    expect(composition).toBeDefined();
    signalPid(composition!.pid, 'SIGKILL');
    await vi.waitFor(() => expect(thrown).toHaveLength(1), 10_000);
    expect(String(thrown[0])).toContain('組合行程的橋斷了');
    await own.close();
    expect(pairProcesses()).toEqual([]);
  }, 60_000);

  it('還在開的時候就 close，等它開完再收掉', async () => {
    const own = compositionRoots();
    const opening = own.open();
    await own.close();
    expect(pairProcesses()).toEqual([]);
    await opening;
  }, 60_000);

  it('收一對出錯時 close 拋出來，根照樣卸', async () => {
    let disposed = 0;
    const own = compositionRoots({
      createRoot: (options) => {
        const root = createLeafRoot(options);
        const dispose = root.dispose.bind(root);
        vi.spyOn(root, 'dispose').mockImplementation(async () => {
          disposed += 1;
          await dispose();
        });
        return root;
      },
      start: async (options) => {
        const pair = await startCliPair(options);
        return {
          ...pair,
          close: async () => {
            await pair.close();
            throw new Error('收一對壞了');
          },
        };
      },
    });
    await own.open();
    expect(await closeErrors(own)).toEqual(['收一對壞了']);
    expect(disposed).toBe(1);
  }, 60_000);

  it('一對起不來時把根卸掉', async () => {
    const dispose = vi.fn(async () => {});
    const own = compositionRoots({
      createRoot: (options) => {
        const root = createLeafRoot(options);
        vi.spyOn(root, 'dispose').mockImplementation(dispose);
        return root;
      },
      start: () => Promise.reject(new Error('起不來')),
    });
    await expect(own.open()).rejects.toThrow('起不來');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('宿主中途結束，close 時拋出來', async () => {
    const lines: string[] = [];
    const own = compositionRoots({
      start: (options) =>
        startCliPair({
          ...options,
          log: (line) => {
            lines.push(line);
            options.log(line);
          },
        }),
    });
    await own.open();
    const host = pairProcesses().find(({ command }) => command.includes('nexus-host '));
    expect(host).toBeDefined();
    signalPid(host!.pid, 'SIGKILL');
    await vi.waitFor(() => expect(lines.join('\n')).toContain('[宿主] 結束了'), 10_000);
    expect(await closeErrors(own)).toEqual([expect.stringContaining('[宿主] 結束了')]);
    expect(pairProcesses()).toEqual([]);
  }, 60_000);

  it.each([undefined, ''])('缺組合行程（%j）直接拋，不跳過', (binary) => {
    expect(() => requireCompositionBinary({ NEXUS_COMPOSITION_BIN: binary })).toThrow(
      /NEXUS_COMPOSITION_BIN 沒設/,
    );
  });
});
