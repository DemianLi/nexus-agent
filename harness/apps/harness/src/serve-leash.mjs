/* global process, setTimeout */
/**
 * 看守程式：起一個 serve（或別的 node 腳本），呼叫端不在了就收掉它。
 *
 * `node serve-leash.mjs <node 的參數…>`
 *
 * - **管道**：自己的 stdin 通往呼叫端。讀到 EOF（呼叫端關掉它，或呼叫端行程結束、由核心關掉），或收到
 *   `SIGTERM`、`SIGINT`、`SIGHUP`，就開始收。收尾開始後，後來的訊號與 EOF 都不理。
 * - **成組**：指令自成一個行程群組。呼叫端要用 `detached` 起這支，否則呼叫端整組被 `SIGKILL` 時它一起死。
 * - **收法**：只對指令本身送一次 `SIGTERM`；{@link GRACE_MS} 後還沒結束就 `SIGKILL` 整組。指令自己結束時，
 *   留在組裡的也 `SIGKILL`。自成一組的子孫不在此列。
 * - **輸出與結束碼**：stdout、stderr 直接接呼叫端給的那兩個；結束碼同指令，被訊號結束是 128+訊號。
 * - **pid**：呼叫端開了 IPC 時送一則 `{ pid }`。
 */

import { spawn } from 'node:child_process';
import { constants } from 'node:os';

/** 比 serve 自己的收尾上限（`process-shutdown.ts` 的 `PROCESS_SHUTDOWN_TIMEOUT_MS`，5 秒）長。 */
const GRACE_MS = 7_000;

let child;
let stopping = false;

function killGroup() {
  const { pid } = child;
  if (!(Number.isInteger(pid) && pid > 1)) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // ESRCH、EPERM（macOS 對只剩殭屍的組）：組裡沒有要收的了。
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  child.kill('SIGTERM');
  setTimeout(killGroup, GRACE_MS);
}

// 先裝訊號處理與 stdin 監聽再起指令：起的當下送到的訊號不會照預設把這支殺掉、留下沒人看的指令。
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stop);
process.stdin.on('end', stop).resume();

child = spawn(process.execPath, process.argv.slice(2), {
  detached: true,
  stdio: ['ignore', 'inherit', 'inherit'],
});
child.on('exit', (code, signal) => {
  killGroup();
  process.exit(signal === null ? code : 128 + constants.signals[signal]);
});
// 給 callback：呼叫端已經不在時，送不出去不能讓這支拋錯結束。
process.send?.({ pid: child.pid }, () => {});
