/**
 * plugin 清單：echo ＋ 一位**在安裝當下就建一個目標**、再把讀回來的目標講給人聽的 `sessions` 參與者。
 *
 * ```
 * pnpm --filter @nexus/harness run cli --patch src/cli-session-participant.patch.yml "回聲一下"
 * ```
 *
 * **它是一顆 plugin，不是一份清單**（[#455](https://github.com/DemianLi/nexus-agent/issues/455)）：
 * 旁邊那份 patch 檔把它 `insert` 到出貨清單上。echo 本來就在出貨清單裡，所以這裡不再自己
 * 列一份。
 *
 * **它證的是 CLI 那條路真的接了 `sessions` 通道**，而不是「goal 域算得對」（那件事在
 * `@nexus/plugin-goal` 自己的測試裡）。`createCliAgent` 那一層只證明 `attachSession`
 * 轉得下去，證不了 `runCli` 真的呼叫它——[#126](https://github.com/DemianLi/nexus-agent/issues/126)。
 *
 * 觀測點是 `subject.notify`：宿主把那句話原樣印在啟動訊息裡。它印得出目標的敘述，就代表參與者
 * 裝上了、寫得動那份日誌、而且寫完當場讀得回來。
 */

import type { NexusPlugin } from '@nexus/core';
import { GoalService } from '@nexus/plugin-goal';

/** 參與者建的那個目標的敘述，測試靠它認出回音。 */
export const PROBE_OBJECTIVE = '證明 CLI 這條路接上了 sessions 通道';

const probe: NexusPlugin = {
  name: 'goal-probe',
  apply(registry) {
    registry.sessions.join((subject) => {
      // 時鐘與 id 都固定：這份 fixture 手動跑的時候輸出要逐字一樣。
      const service = new GoalService(subject.log, { now: () => 0, newGoalId: () => 'goal-probe' });
      service.create({ objective: PROBE_OBJECTIVE });
      subject.notify?.(`goal-probe：${service.get()?.objective ?? '讀不回來'}`);
    });
  },
};

export default probe;
