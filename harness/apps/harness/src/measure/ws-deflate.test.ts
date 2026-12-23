import type { ChildProcess } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  files: new Map<string, string>(),
  outputs: new Map<string, string>(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFile = Object.assign(() => {}, {
    [Symbol.for('nodejs.util.promisify.custom')]: (command: string, args: string[]) =>
      Promise.resolve({ stdout: fake.outputs.get([command, ...args].join(' ')) ?? '' }),
  });
  return { ...actual, execFile };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      const content = fake.files.get(String(args[0]));
      return content === undefined ? actual.readFile(...args) : Promise.resolve(content);
    },
  };
});

const { parseProcStatBusy, parseProcStatCpu, parseProcStatusRss, serveUsage } =
  await import('./ws-deflate.js');

const STATUS = `Name:\tnode
VmPeak:\t 9000000 kB
VmSize:\t 8000000 kB
VmHWM:\t  654321 kB
VmRSS:\t  123456 kB
RssAnon:\t  100000 kB
RssFile:\t   23456 kB
`;

// 第 14 欄 utime＝5000、第 15 欄 stime＝250；行程名帶空白與 `)`。
const STAT =
  '4242 (a) node serve) S 41 4243 4244 4245 4246 4247 11 12 13 14 5000 250 77000 9900000 20 0 7 0 123456789\n';

// 欄序：user nice system idle iowait irq softirq steal guest guest_nice。
const PROC_STAT = `cpu  1 20 300 4000 50000 600000 7000000 80000000 900000000 1000000000
cpu0 2 3 5 7 11 13 17 19 23 29
intr 31 37
`;

describe('parseProcStatusRss', () => {
  it('取 VmRSS，kB 換成 byte', () => {
    expect(parseProcStatusRss(STATUS)).toBe(126_418_944);
  });

  it('沒有 VmRSS 就拋', () => {
    expect(() => parseProcStatusRss(STATUS.replace(/^VmRSS:.*\n/mu, ''))).toThrow();
  });
});

describe('parseProcStatCpu', () => {
  it('utime 加 stime 除以每秒 tick 數，行程名裡的空白與 `)` 不讓欄位位移', () => {
    expect(parseProcStatCpu(STAT, 250)).toBe(21);
    expect(parseProcStatCpu(STAT, 100)).toBe(52.5);
  });
});

describe('parseProcStatBusy', () => {
  it('只加總第一行的 user nice system irq softirq steal', () => {
    expect(parseProcStatBusy(PROC_STAT, 1000)).toBe(87_600.321);
  });
});

describe('serveUsage 的記憶體來源', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const usageOn = (value: NodeJS.Platform) => {
    Object.defineProperty(process, 'platform', { ...platform, value });
    return serveUsage({ pid: 4242 } as ChildProcess);
  };

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    fake.files.clear();
    fake.outputs.clear();
  });

  it('Linux 讀 /proc/<pid>/status 的 VmRSS', async () => {
    fake.files.set('/proc/4242/status', STATUS);
    fake.files.set('/proc/4242/stat', STAT);
    fake.outputs.set('getconf CLK_TCK', '250\n');
    fake.outputs.set('ps -o rss= -p 4242', '  777\n');

    await expect(usageOn('linux')).resolves.toEqual({ memoryBytes: 126_418_944, cpuSeconds: 21 });
  });

  it('其他平台讀 ps 的 rss', async () => {
    fake.files.set('/proc/4242/status', STATUS);
    fake.outputs.set('ps -o rss= -p 4242', '  777\n');
    fake.outputs.set('ps -o time= -p 4242', '01:02.50\n');

    await expect(usageOn('freebsd')).resolves.toEqual({ memoryBytes: 795_648, cpuSeconds: 62.5 });
  });
});
