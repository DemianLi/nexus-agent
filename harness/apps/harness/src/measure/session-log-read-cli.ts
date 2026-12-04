/**
 * 讀一份大日誌的時間；記憶體用 `/usr/bin/time` 量這個行程。Rust 那一側是 `host/examples/session_log_read.rs`。
 *
 * ```bash
 * pnpm --filter @nexus/harness exec tsx --tsconfig ../../../tsconfig.runtime.json src/measure/session-log-read-cli.ts <世代檔> [--generate 顆數x位元組]
 * ```
 *
 * 帶 `--generate` 只寫出那一份（session id 是 `measure`），不量。
 *
 * @module
 */

import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

import { SESSION_LOG_FORMAT_VERSION } from '@nexus/core';

import { parseJsonlSessionBody } from '../jsonl-session-store.js';

const { values, positionals } = parseArgs({
  options: { generate: { type: 'string' } },
  allowPositionals: true,
});
const path = positionals[0];
if (path === undefined) throw new Error('要給世代檔的路徑');

if (values.generate !== undefined) {
  const [count, bytes] = values.generate.split('x').map(Number);
  const system = 'x'.repeat(bytes!);
  const file = openSync(path, 'wx', 0o600);
  const header = { type: 'session', version: SESSION_LOG_FORMAT_VERSION, id: 'measure' };
  writeSync(file, `${JSON.stringify({ ...header, createdAt: Date.now() })}\n`);
  for (let seq = 0; seq < count!; seq += 1) {
    const data = { system, reason: 'change' };
    writeSync(file, `${JSON.stringify({ type: 'request/system', seq, time: Date.now(), data })}\n`);
  }
  closeSync(file);
} else {
  const started = performance.now();
  const file = readFileSync(path);
  const body = file.subarray(file.indexOf(0x0a) + 1);
  const { events, validBytes } = parseJsonlSessionBody('measure', body, {
    version: SESSION_LOG_FORMAT_VERSION,
    recovery: 'recoverable',
  });
  const ms = performance.now() - started;
  console.log(`ts events=${events.length} bytes=${validBytes} ms=${ms.toFixed(1)}`);
}
