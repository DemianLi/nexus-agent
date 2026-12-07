import { deriveApprovalChannel } from '@nexus/core';
import type { ApprovalChannel, ApprovalPolicy } from '@nexus/core';

import { createCliAgent } from './assembly-root.js';
import type { AssembleOptions, CompatConfig, NexusAssembly, Surface } from './cordis-root.js';
import type { FunctionPluginHost } from './plugin-host.js';
import type { ServerLog } from './server-log.js';
import type { HostShutdown, ShutdownOwner } from './shutdown-owner.js';

export interface AssemblyRoot {
  readonly tree: FunctionPluginHost;
  /** 宿主自己的收尾清單：{@link AssemblyRoot.dispose} 先收它。 */
  readonly shutdown: HostShutdown;
  attachLog(serverLog: ServerLog): Promise<void>;
  shutdownOwner(): Promise<ShutdownOwner>;
  boot(surface: Surface, config: CompatConfig): Promise<NexusAssembly>;
  dispose(): Promise<void>;
}

export function buildCliAgent(
  config: CompatConfig,
  invocation: Parameters<NexusAssembly['create']>[0],
  options: AssembleOptions = {},
): ReturnType<typeof createCliAgent> {
  return createCliAgent(
    invocation,
    options.plugins ?? config.plugins,
    config.cwd,
    // 樹上的會話查找（#1463）：兩個產品入口的每一次組裝都往它登記；呼叫端自己給的 `session.sessionLookup` 優先（測試）。
    config.sessionLookup === undefined
      ? options.session
      : { sessionLookup: config.sessionLookup, ...options.session },
  );
}

/**
 * 這個入口的預設答題管道：從入口的核准政策算（#1458 Q1 (c)）。
 *
 * CLI 傳 `HEADLESS_APPROVALS`（沒有人在）、serve 傳 `undefined`（有人在）：入口知道自己的情境，ask-user 只消費。
 * 兩個入口的組裝一律等得到答覆（langgraph 給 `PrunedMemorySaver`，native 在行程內 await），與組裝根（`assembly-root.ts`）用同一支
 * `deriveApprovalChannel`、同一個條件，由 `ask-user-on-tree.test.ts` 對一次。兩個 loop 一樣：native 在沒人可問的呼叫上放 `NO_HUMAN_INPUT`，那顆呼叫自己判成
 * 沒有管道（[#2358](https://github.com/DemianLi/nexus-agent/issues/2358)），不靠這裡。
 *
 * @param approvals - 這個入口給組裝的核准政策（`createCliAgent` 的 `session.approvals`）。
 */
export function entryApprovalChannel(approvals?: ApprovalPolicy): ApprovalChannel {
  return deriveApprovalChannel({
    ...(approvals?.enabled !== undefined && { approvalsEnabled: approvals.enabled }),
    awaitsAnswer: true,
  });
}
