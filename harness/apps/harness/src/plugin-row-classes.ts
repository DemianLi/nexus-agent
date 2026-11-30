/**
 * 清單上每一列「改了之後什麼時候生效」的分類（[#1406](https://github.com/DemianLi/nexus-agent/issues/1406)）。
 *
 * 依據 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/plugin-reload-classification-2026-10-08.md，**以 develop 今天的程式碼為準**：那份文件寫在 #669 把幾顆
 * 組裝點自己建的插件搬進清單之前，A 表的「出貨」欄與 R2／R3 那一段已經過期，已在同一張 PR 更正。
 *
 * ## 三個類別
 *
 * | 類別 | 改了之後 | 判定 |
 * |---|---|---|
 * | `startup-read` | 重啟才生效；新對話照舊用啟動時的值 | 值或掛沒掛變了（{@link snapshotsDiffer}，同 `reportStartupDrift`） |
 * | `mount-restart` | 掛不掛改了，要重啟才生效；設定改了仍是新對話生效 | 掛沒掛變了 |
 * | `next-thread` | 新對話生效 | 宣告變了（{@link rowKey}） |
 *
 * **只講設定與掛不掛，不講程式碼版本。** 重讀換不到程式碼（`import()` 有 ESM 快取，見 `thread-plugin-list.ts` 檔頭），換版本
 * 是版本路由的事（決議 §3-2 第 6 條）。所以「宿主 import 了這顆的值」不能讓它歸 `mount-restart`：宿主 import 的是純函式與
 * 常數（`renderGoalRoundPrompt`、`applyGoalEvent`、`recordedSandboxMode`、`*_SERVICE` 名字），那是程式碼版本的耦合，
 * 不是掛不掛的耦合。**判準是：home 層把那一列翻成 `disabled: true` 之後，下一條 thread 實際有沒有變。**
 *
 * ## `mount-restart` 目前是空的（PM 2026-10-12 拍板）
 *
 * 分類文件曾把 goal、sandbox-policy、workspace-changes 歸這一類（R2／R3）。逐顆對宿主核過，今天都不成立：
 *
 * - **goal**：`assembly-root.ts` 的 `createCliAgent` 每次組裝各從 services 拿一份 `goals`（`GOALS_SERVICE`），沒掛就是 `undefined`，排程器
 *   全用 `goals?.` 接；`serve-run.ts` 的 `runServe` 裡的 `goalDriver` 是那一條 thread 自己那次組裝的。
 * - **workspace-changes**：`assembly-root.ts` 的 `createCliAgent` 每次組裝各取一份（`WORKSPACE_CHANGES_SERVICE`）；`serve-run.ts` 的 `runServe` 在 thread 組裝區塊裡取兩次，沒掛就
 *   缺席；`wire-handler.ts` 讀它的兩處（變更摘要、`workspaceChanges` 服務）讀的是 `ready.get(threadId)?.workspaceChanges`，一條 thread 一份。它是
 *   `cordis.serve.yml` 的一列，不是組裝點自己建的。
 * - **sandbox-policy**：控制器每條 thread 組裝時各建一個（`assembly-root.ts` 的 `createCliAgent` 裡 `new SandboxModeController`）。**關掉它的後果不是「照舊」而是
 *   「建不起來」**：有 `--workspace` 又沒掛這一列，那條 thread 的組裝直接拋（`plugin-row-rules.ts` 上 `workspaceRequired` 那一句），重讀之後每條新 thread 都是。
 *   這跟 #1405 Q1「必掛的列掉了，只讓這一條 thread 建不起來，大聲報出來」同一路，不另做處理。
 * - **permission-presets**（不在 PM 的 R2／R3 名單上，順手補記）：同一種後果，有 `--workspace` 又沒掛這一列，組裝一樣拋
 *   （`assembly-root.ts` 的必掛檢查）；它是 `/permission` 的唯一入口。
 *
 * `commands` 不是清單上的一列（`cordis.yml`／`cordis.serve.yml` 只有 `commands-invariant`），執行器是宿主自己建的
 * （`cli.ts` 與 `wire-handler.ts` 各用 `createCommandExecutor` 建），沒有可以切的列。
 *
 * 類別、判定與守衛測試照樣在：之後有哪一列真的是「掛不掛要重啟」，改一格就行。
 *
 * @module
 */

import { sessionPersistencePlugin } from '@nexus/core';
import type { NexusPlugin } from '@nexus/core';

import { browserSessionPlugin } from './settings/browser-session.js';
import { backgroundSubagentsPlugin } from './settings/background-subagents.js';
import { deliverableFilesPlugin } from './settings/deliverable-files.js';
import { downlinkPlugin } from './settings/downlink.js';
import { embedLoginPlugin } from './settings/embed-login.js';
import { goalRoundCapPlugin } from './settings/goal-round-cap.js';
import { threadDeletionStorePlugin } from './settings/thread-deletion-store.js';
import { liveModelPlugin } from './settings/live-model.js';
import { attachmentImagesPlugin } from './settings/attachment-images.js';
import { hostToolsPlugin } from './settings/host-tools.js';
import { loggerConsolePlugin } from './settings/logger-console.js';
import { memoryGaugePlugin } from './settings/memory-gauge.js';
import { opsEndpointsPlugin } from './settings/ops-endpoints.js';
import { processModelPlugin } from './settings/process-model.js';
import { projectionFlushPlugin } from './settings/projection-flush.js';
import { sessionReferencePlugin } from './settings/session-reference.js';
import { spillPolicyPlugin } from './settings/spill-policy.js';
import { subagentModelSelectionPlugin } from './settings/subagent-model-selection.js';
import { threadCapacityPlugin } from './settings/thread-capacity.js';
import { threadSearchPlugin } from './settings/thread-search.js';
import { threadTitleLlmPlugin } from './settings/thread-title-llm.js';
import { threadTitlePlugin } from './settings/thread-title.js';
import { toolResultStashPlugin } from './settings/tool-result-stash.js';
import { toolTextPlugin } from './settings/tool-text.js';
import { turnTimeoutPlugin } from './settings/turn-timeout.js';
import { ROW_RULES } from './plugin-row-rules.js';
import type { RowReloadClass } from './plugin-row-rules.js';

/** 一列改了之後什麼時候生效。 */
export type RowClass = RowReloadClass;

/**
 * 起動期讀一次的那幾顆（`startupSetting`／`startupEntryMounted` 的呼叫者在 `serve-run.ts` 起動那一段）。
 *
 * **`startup-read` 這一類只從這份名單來**，分類表不再抄一次：兩邊各寫一次就是兩份真相。
 */
export const STARTUP_READ_PLUGINS: readonly NexusPlugin<unknown>[] = [
  browserSessionPlugin,
  threadTitlePlugin,
  deliverableFilesPlugin,
  sessionPersistencePlugin,
  toolTextPlugin,
  projectionFlushPlugin,
  toolResultStashPlugin,
  spillPolicyPlugin,
  backgroundSubagentsPlugin,
  liveModelPlugin,
  subagentModelSelectionPlugin,
  threadTitleLlmPlugin,
  threadSearchPlugin,
  sessionReferencePlugin,
  threadCapacityPlugin,
  memoryGaugePlugin,
  opsEndpointsPlugin,
  embedLoginPlugin,
  downlinkPlugin,
  loggerConsolePlugin,
  attachmentImagesPlugin,
  hostToolsPlugin,
  goalRoundCapPlugin,
  threadDeletionStorePlugin,
  turnTimeoutPlugin,
  processModelPlugin,
] as readonly NexusPlugin<unknown>[];

/** 表上的一格。 */
export interface RowClassEntry {
  /** 只會是 `next-thread` 或 `mount-restart`；`startup-read` 由 {@link STARTUP_READ_PLUGINS} 決定。 */
  readonly class: Exclude<RowClass, 'startup-read'>;
  /** 要讀的人注意的一句；沒有就省略。`mount-restart` 一律要寫理由。 */
  readonly note?: string;
}

/**
 * 出貨清單（`cordis.yml`、`cordis.serve.yml`）每一列的分類，以列 id 為鍵。
 *
 * **起動期讀的那幾列不在這張表上**，它們由 {@link STARTUP_READ_PLUGINS} 決定。
 * 表上沒有的列（使用者 `insert` 進來的）一律當 `next-thread`：重讀會讓它掛上，這是 #1405 的行為。
 */
export const ROW_CLASSES: ReadonlyMap<string, RowClassEntry> = new Map(
  ROW_RULES.flatMap((rule): [string, RowClassEntry][] =>
    rule.reload === 'startup-read'
      ? []
      : [
          [
            rule.id,
            {
              class: rule.reload,
              ...(rule.reloadNote !== undefined && { note: rule.reloadNote }),
            },
          ],
        ],
  ),
);

/**
 * 一列屬於哪一類。
 *
 * @param id - 列 id。
 * @param pluginName - 那一列解析出來的插件名；模組那一步就掉了的列沒有。
 * @returns 類別。
 */
export function classOfRow(id: string, pluginName: string | undefined): RowClass {
  if (
    pluginName !== undefined &&
    STARTUP_READ_PLUGINS.some((plugin) => plugin.name === pluginName)
  ) {
    return 'startup-read';
  }
  return ROW_CLASSES.get(id)?.class ?? 'next-thread';
}
