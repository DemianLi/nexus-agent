import type { ChildProcess } from 'node:child_process';
import type * as FsPromises from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  hostCpu,
  parseProcStatCpu,
  parseProcStatHostBusy,
  parseProcStatusRss,
  serveUsage,
} from './ws-deflate.js';

/** 放進來的路徑讀到固定內容，其餘照讀真的檔。 */
const fixedFiles = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: async (path: string, encoding: BufferEncoding) =>
      fixedFiles.get(path) ?? actual.readFile(path, encoding),
  };
});

const STATUS = [
  'Name:\tnode',
  'VmPeak:\t 1304000 kB',
  'VmSize:\t 1203000 kB',
  'VmHWM:\t  752000 kB',
  'VmRSS:\t  732672 kB',
  'RssAnon:\t  650000 kB',
  'RssFile:\t   82672 kB',
  '',
].join('\n');

// utime 是第 14 欄、stime 第 15 欄；行程名同時有空白和 `)`。
const PID_STAT =
  '4242 (node (serve) main) S 1 4242 4242 0 -1 4194304 9100 12 3 4 1234 567 89 90 20 0 11 0 555555 1232896000 183168\n';

const HOST_STAT = [
  'cpu  1000 200 300 50000 4000 50 60 7 8000 900',
  'cpu0 500 100 150 25000 2000 25 30 3 4000 450',
  'intr 123456',
  '',
].join('\n');

describe('ws-deflate 的 /proc 解析', () => {
  it('RSS 是 status 的 VmRSS，換成 byte', () => {
    expect(parseProcStatusRss(STATUS)).toBe(750_256_128);
  });

  it('status 沒有 VmRSS 就拋', () => {
    expect(() => parseProcStatusRss('Name:\tnode\n')).toThrow('找不到 VmRSS');
  });

  it('行程的 CPU 秒是 utime＋stime 除以 ticks', () => {
    expect(parseProcStatCpu(PID_STAT, 100)).toBe(18.01);
    expect(parseProcStatCpu(PID_STAT, 250)).toBe(7.204);
  });

  it('整機忙碌秒只加第一行的 user nice system irq softirq steal', () => {
    expect(parseProcStatHostBusy(HOST_STAT, 100)).toBe(16.17);
    expect(parseProcStatHostBusy(HOST_STAT, 250)).toBe(6.468);
  });
});

describe('serveUsage 在 Linux 上讀 /proc', () => {
  it('RSS 與 CPU 秒照 status、stat 的內容算', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    fixedFiles.set('/proc/4242/status', STATUS);
    fixedFiles.set('/proc/4242/stat', PID_STAT);
    try {
      // `getconf CLK_TCK` 是真的跑，Linux 與 macOS 都回 100。
      await expect(serveUsage({ pid: 4242 } as ChildProcess)).resolves.toEqual({
        memoryBytes: 750_256_128,
        cpuSeconds: 18.01,
      });
    } finally {
      Object.defineProperty(process, 'platform', platform);
      fixedFiles.clear();
    }
  });
});

// 上面比的是固定內容；這裡讓 Linux 上讀 `/proc` 的兩條路對真的行程跑一次。
describe.runIf(process.platform === 'linux')('ws-deflate 讀真的 /proc', () => {
  const self = { pid: process.pid } as ChildProcess;

  it('RSS 與 CPU 秒跟這個行程自己回報的同一個量級', async () => {
    const usage = await serveUsage(self);
    const rss = process.memoryUsage().rss;
    expect(usage.memoryBytes).toBeGreaterThan(rss / 2);
    expect(usage.memoryBytes).toBeLessThan(rss * 2);
    expect(usage.cpuSeconds).toBeGreaterThan(0);
    const cpu = await hostCpu(self);
    expect(cpu!.host).toBeGreaterThan(cpu!.viewerProcess);
  });
});
