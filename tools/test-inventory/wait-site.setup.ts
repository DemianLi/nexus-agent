// 盤點用（#4827）：`vi.waitFor` 逾時重拋最後一次的錯，堆疊只有計時器那一段。把「測試從哪一行走進來等」接在後面，`prove.py` 才對得回測試。
import { vi } from 'vitest';

const real = vi.waitFor;

vi.waitFor = ((...args: Parameters<typeof real>) => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 100;
  const site = new Error('site');
  Error.stackTraceLimit = limit;
  return real(...args).catch((error: unknown) => {
    if (error instanceof Error) {
      const frames = (site.stack ?? '').split('\n').filter((l) => /^\s+at /u.test(l));
      error.stack = [error.stack ?? String(error), ...frames].join('\n');
    }
    throw error;
  });
}) as typeof real;
