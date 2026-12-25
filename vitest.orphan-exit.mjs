/* global process */
/**
 * 每個 vitest worker 的預載（`--import`）：父行程（vitest 主行程）不在了就結束自己
 * （[#4427](https://github.com/DemianLi/nexus-agent/issues/4427)）。
 *
 * 主行程被 `SIGKILL` 時 fork worker 會活著把手上的測試跑完，它起的 Chrome、serve 也跟著留下。worker 一結束，
 * 通往看守程式（`serve-leash.mjs`）的管道由核心關掉，serve 照樣走完自己的收尾；playwright 在 `exit` 事件上收 Chrome。
 *
 * 只在 IPC 斷線時動作：正常收 worker 是主行程送訊號，不斷線。沒有 IPC 的行程與 worker thread 收不到這個事件。
 */

// 先存下真的 `exit`：vitest 跑測試時把 `process.exit` 換成只會拋錯的版本。
const exit = process.exit.bind(process);

// 結束碼非 0：萬一主行程還在，這個 worker 上沒跑完的測試會報錯，不會漏掉。
process.once('disconnect', function nexusOrphanExit() {
  exit(1);
});
