/* global process, setInterval, URL */
/**
 * 測試中間行程的預載（`--import <本檔>?parent=<pid>`）：起它的行程不在了就結束自己。
 *
 * 給「停住等測試來殺、或握著看守程式管道」的子行程用：vitest worker 被中途結束時測試的 `finally` 不跑
 * （[#4427](https://github.com/DemianLi/nexus-agent/issues/4427)）。看父行程 pid 而不靠 IPC：不改子行程自己的 IPC 行為，
 * 計時器 `unref`，跑完就結束的子行程照樣自己結束。
 */

const parent = Number(new URL(import.meta.url).searchParams.get('parent'));

// 比對起它的那支的 pid，而不是啟動當下看到的：啟動前父行程就已經不在的也收得掉。
setInterval(() => {
  if (process.ppid !== parent) process.exit(1);
}, 500).unref();
