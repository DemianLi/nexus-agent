/**
 * 暫時的量測（#4249）：開一個資料夾給 `serve-start-timing.setup.ts` 寫，跑完把每一行加前綴 `[nx4249] ` 印到標準輸出，
 * CI 的 job 日誌 grep 得到。只在 CI 或預先給了 `NX4249_TIMING_DIR` 時開。合併前拿掉。
 */

import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup(): (() => void) | undefined {
  if (process.env.NX4249_TIMING_DIR === undefined) {
    if (process.env.CI === undefined) return undefined;
    process.env.NX4249_TIMING_DIR = mkdtempSync(join(tmpdir(), 'nx4249-'));
  }
  const dir = process.env.NX4249_TIMING_DIR;
  return () => {
    const lines = readdirSync(dir)
      .filter((name) => name.endsWith('.ndjson.txt'))
      .flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n'))
      .filter((line) => line !== '');
    console.log(`[nx4249] records=${String(lines.length)}`);
    for (const line of lines) console.log(`[nx4249] ${line}`);
  };
}
