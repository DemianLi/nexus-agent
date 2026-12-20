/**
 * 暫時的量測（#4249）：每支起過 serve 的測試寫一行 JSON（檔、測試、整支耗時、每次起 serve 的階段耗時），
 * 由 `serve-start-timing.global.ts` 收尾時印出。合併前拿掉。
 */

import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach } from 'vitest';

type Laps = Record<string, number>;

const dir = process.env.NX4249_TIMING_DIR;
let current: { readonly t0: number; readonly starts: Laps[] } | undefined;
const outside: Laps[] = [];
let file = '';

function write(record: Record<string, unknown>): void {
  if (dir === undefined) return;
  appendFileSync(join(dir, `${String(process.pid)}.ndjson.txt`), `${JSON.stringify(record)}\n`);
}

(globalThis as Record<string, unknown>).__nx4249ServeStart = {
  record: ({ laps }: { laps: Laps }) => {
    (current?.starts ?? outside).push(laps);
  },
};

beforeEach((context) => {
  file = context.task.file.name;
  current = { t0: performance.now(), starts: [] };
});

afterEach((context) => {
  const test = current;
  current = undefined;
  if (test === undefined || test.starts.length === 0) return;
  write({
    file,
    test: context.task.name,
    testMs: Math.round(performance.now() - test.t0),
    timeout: context.task.timeout,
    state: context.task.result?.state ?? 'unknown',
    starts: test.starts,
  });
});

afterAll(() => {
  if (outside.length > 0) write({ file, test: '(hook)', starts: outside });
});
