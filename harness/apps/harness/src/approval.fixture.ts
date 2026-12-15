/**
 * 一顆 plugin，標兩個工具為要人核准。
 *
 * **它存在是因為瀏覽器裡的「核准工具」要它**：預設清單不觸發任何中斷，沒有這一份，
 * 核准那一步在瀏覽器裡跑不出來。
 *
 * ```
 * pnpm --filter @nexus/harness run serve --patch src/approval.patch.yml --process-model single
 * ```
 *
 * **它是一顆 plugin，不是一份清單**：
 * 旁邊那份 patch 檔把它 `insert` 到出貨清單上。
 *
 * `write_file` 是基座自己帶的工具，擋它是合法的：閘門拿到的是執行當下的那一次呼叫，沒有名字宇宙要對齊。
 */

import type { NexusPlugin } from '@nexus/core';
import { ECHO_TOOL_NAME } from '@nexus/plugin-echo';

export const GATED_TOOL_NAMES: readonly string[] = [ECHO_TOOL_NAME, 'write_file'];

const gatePlugin: NexusPlugin = {
  name: 'approval-demo',
  apply(registry) {
    // 一位 listener 判所有工具，而不是逐個工具註冊一筆：名字在 `exec` 上，不在我們手上的一份表裡。
    registry.approvals.gate((exec, next) =>
      GATED_TOOL_NAMES.includes(exec.name)
        ? { kind: 'ask', reason: `${exec.name} 會動到外面，先給人看過` }
        : next(),
    );
  },
};

export default gatePlugin;
