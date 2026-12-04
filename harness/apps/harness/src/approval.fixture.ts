/**
 * 一顆 plugin，標兩個工具為要人核准。
 *
 * **它存在是因為驗收句要它。** Phase 5 的驗收是「瀏覽器完成提問 → 看事件流 →
 * **核准工具** → 收結果」，而預設清單不觸發任何中斷 —— 沒有這一份，
 * 那半句在瀏覽器裡跑不出來。
 *
 * ```
 * pnpm --filter @nexus/harness run serve --patch src/approval.patch.yml
 * ```
 *
 * **它是一顆 plugin，不是一份清單**（[#455](https://github.com/DemianLi/nexus-agent/issues/455)）：
 * 旁邊那份 patch 檔把它 `insert` 到出貨清單上。
 *
 * 出廠的假模型腳本會呼叫 `write_file`，所以一條假對話停一次。`echo` 出廠停用（#3515）；掛回來（連同舊腳本）才會先停在 `echo`。
 *
 * `write_file` 是基座自己帶的工具，擋它是合法的 —— **而且現在不必再向誰證明它存在**：
 * 閘門拿到的是執行當下的那一次呼叫，沒有名字宇宙要對齊（[#111](https://github.com/DemianLi/nexus-agent/issues/111)）。
 */

import type { NexusPlugin } from '@nexus/core';
import { ECHO_TOOL_NAME } from '@nexus/plugin-echo';

/** 這份清單裡要人核准的工具。 */
export const GATED_TOOL_NAMES: readonly string[] = [ECHO_TOOL_NAME, 'write_file'];

const gatePlugin: NexusPlugin = {
  name: 'approval-demo',
  apply(registry) {
    // 一位 listener 判所有工具，而不是逐個工具註冊一筆 —— 這正是換掉宣告式清單之後
    // 該有的寫法：名字在 `exec` 上，不在我們手上的一份表裡。
    registry.approvals.gate((exec, next) =>
      GATED_TOOL_NAMES.includes(exec.name)
        ? { kind: 'ask', reason: `${exec.name} 會動到外面，先給人看過` }
        : next(),
    );
  },
};

export default gatePlugin;
