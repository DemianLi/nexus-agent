/**
 * 入口持有的根裡不依 Cordis 的部分：Cordis 根（`cordis-root.ts`）與組合模式葉子的根（`leaf-root.ts`）共用。
 *
 * @module
 */

import { deriveApprovalChannel } from '@nexus/core';
import type { ApprovalChannel, ApprovalPolicy } from '@nexus/core';

import { createCliAgent } from './assembly-root.js';
import type { AssembleOptions, CompatConfig, NexusAssembly, Surface } from './cordis-root.js';
import type { FunctionPluginHost } from './plugin-host.js';
import type { ServerLog } from './server-log.js';
import type { HostShutdown, ShutdownOwner } from './shutdown-owner.js';

/** 入口持有的根裡，serve 用得到的那一面。 */
export interface AssemblyRoot {
  readonly tree: FunctionPluginHost;
  /** 宿主自己的收尾清單：{@link AssemblyRoot.dispose} 先收它。 */
  readonly shutdown: HostShutdown;
  /** 把樹自己的 logger 接到伺服器日誌；沒有樹的 logger 時什麼都不做。 */
  attachLog(serverLog: ServerLog): Promise<void>;
  /** 背景清掃這類東西登記在哪裡。 */
  shutdownOwner(): Promise<ShutdownOwner>;
  /** 交出組裝服務。 */
  boot(surface: Surface, config: CompatConfig): Promise<NexusAssembly>;
  /** 收掉根；還沒建或已收掉時什麼都不做。 */
  dispose(): Promise<void>;
}

/** 照入口交的宿主值組一個 agent；收尾由呼叫端登記。 */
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
