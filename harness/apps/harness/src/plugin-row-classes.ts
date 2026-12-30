/**
 * 清單上每一列「改了之後什麼時候生效」的分類。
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
 * 是版本路由的事。所以「宿主 import 了這顆的值」不能讓它歸 `mount-restart`：那是程式碼版本的耦合，
 * 不是掛不掛的耦合。**判準是：home 層把那一列翻成 `disabled: true` 之後，下一條 thread 實際有沒有變。**
 *
 * ## `mount-restart` 是空的
 *
 * goal、sandbox-policy、workspace-changes 看起來像這一類，逐顆對宿主核過都不是：
 *
 * - **goal**：`assembly-root.ts` 的 `createCliAgent` 每次組裝各從 services 拿一份 `goals`（`GOALS_SERVICE`），沒掛就是 `undefined`，排程器
 *   全用 `goals?.` 接；`serve-run.ts` 的 `runServe` 裡的 `goalDriver` 是那一條 thread 自己那次組裝的。
 * - **workspace-changes**：`assembly-root.ts` 的 `createCliAgent` 每次組裝各取一份（`WORKSPACE_CHANGES_SERVICE`）；`serve-run.ts` 的 `runServe` 在 thread 組裝區塊裡取兩次，沒掛就
 *   缺席；`wire-handler.ts` 讀它的兩處（變更摘要、`workspaceChanges` 服務）讀的是 `ready.get(threadId)?.workspaceChanges`，再用那條 thread 的 root 日誌取 `serviceFor`，按 thread 分。它是
 *   `cordis.serve.yml` 的一列，不是組裝點自己建的。
 * - **sandbox-policy**：控制器每條 thread 組裝時各建一個（那一列的 `mountSandboxPolicy` 裡建）。**關掉它的後果不是「照舊」而是
 *   「建不起來」**：有 `--workspace` 又沒掛這一列，那條 thread 的組裝直接拋（`plugin-row-rules.ts` 上 `workspaceRequired` 那一句），重讀之後每條新 thread 都是。
 *   必掛的列掉了，只讓這一條 thread 建不起來、大聲報出來，不另做處理。
 * - **permission-presets**：同一種後果，有 `--workspace` 又沒掛這一列，組裝一樣拋
 *   （`assembly-root.ts` 的必掛檢查）；它是 `/permission` 的唯一入口。
 *
 * `commands` 不是清單上的一列（`cordis.yml`／`cordis.serve.yml` 都沒有），執行器是宿主自己建的
 * （`cli.ts` 與 `wire-handler.ts` 各用 `createCommandExecutor` 建），沒有可以切的列。
 *
 * 類別、判定與守衛測試都在：哪一列真的是「掛不掛要重啟」，改一格就行。
 *
 * @module
 */

import { sessionPersistencePlugin } from '@nexus/core';
import type { NexusPlugin } from '@nexus/core';
import { LIVE_MODEL_ID, liveModelConfigSchema } from '@nexus/model';

import { accountPolicyPlugin } from './settings/account-policy.js';
import { accountSessionPlugin } from './settings/account-session.js';
import { browserSessionPlugin } from './settings/browser-session.js';
import { backgroundSubagentsPlugin } from './settings/background-subagents.js';
import { deliverableFilesPlugin } from './settings/deliverable-files.js';
import { downlinkPlugin } from './settings/downlink.js';
import { embedLoginPlugin } from './settings/embed-login.js';
import { goalRoundCapPlugin } from './settings/goal-round-cap.js';
import { threadDeletionStorePlugin } from './settings/thread-deletion-store.js';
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
import { turnLabelLlmPlugin } from './settings/turn-label-llm.js';
import { turnStatsPlugin } from './settings/turn-stats.js';
import { threadTitlePlugin } from './settings/thread-title.js';
import { toolResultStashPlugin } from './settings/tool-result-stash.js';
import { toolTextPlugin } from './settings/tool-text.js';
import { turnTimeoutPlugin } from './settings/turn-timeout.js';
import { ROW_RULES } from './plugin-row-rules.js';
import type { RowReloadClass, RowRule } from './plugin-row-rules.js';

/** 一列改了之後什麼時候生效。 */
export type RowClass = RowReloadClass;

/**
 * 起動期讀一次的那幾顆**只講設定的列**（`startupSetting`／`startupEntryMounted` 的呼叫者在 `serve-run.ts` 起動那一段）。
 *
 * 起動期讀的**插件列**（`startupRowConfig` 的呼叫者）不在這裡，在 {@link STARTUP_READ_ROWS}；兩份合起來是 {@link STARTUP_READERS}。
 */
export const STARTUP_READ_PLUGINS: readonly NexusPlugin<unknown>[] = [
  browserSessionPlugin,
  accountPolicyPlugin,
  accountSessionPlugin,
  threadTitlePlugin,
  deliverableFilesPlugin,
  sessionPersistencePlugin,
  toolTextPlugin,
  projectionFlushPlugin,
  toolResultStashPlugin,
  spillPolicyPlugin,
  backgroundSubagentsPlugin,
  subagentModelSelectionPlugin,
  threadTitleLlmPlugin,
  turnLabelLlmPlugin,
  threadSearchPlugin,
  turnStatsPlugin,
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

/** 起動期讀的插件列各自的 `Config`，鍵是 manifest id。 */
const STARTUP_READ_ROW_CONFIGS: ReadonlyMap<
  string,
  NonNullable<NexusPlugin<unknown>['Config']>
> = new Map([[LIVE_MODEL_ID, liveModelConfigSchema]]);

/**
 * 起動期讀一次的**插件列**：`rules` 上 `startup-read`、specifier 是 `@nexus/plugin-*` 的那幾列，各配它的 `Config`，
 * 形狀同 {@link STARTUP_READ_PLUGINS} 的一顆，好讓快照與待重啟的判定用同一支讀（`startupSetting` 照名字找，插件列的名字就是 manifest id）。
 *
 * @throws 表上有這樣一列卻沒配 `Config`。
 */
export function startupReadRowsOf(
  rules: readonly Pick<RowRule, 'id' | 'pluginName' | 'specifier' | 'reload'>[],
  configs: ReadonlyMap<string, NonNullable<NexusPlugin<unknown>['Config']>>,
): readonly NexusPlugin<unknown>[] {
  return rules
    .filter((rule) => rule.reload === 'startup-read' && rule.specifier.startsWith('@nexus/plugin-'))
    .map((rule) => {
      const Config = configs.get(rule.pluginName);
      if (Config === undefined) {
        throw new Error(`${rule.id} 是起動期讀的插件列，plugin-row-classes.ts 卻沒有配它的 Config`);
      }
      return { name: rule.pluginName, Config, apply: () => undefined };
    });
}

/** 出貨的 `ROW_RULES` 上起動期讀的插件列（今天只有 `live-model`），見 {@link startupReadRowsOf}。 */
export const STARTUP_READ_ROWS: readonly NexusPlugin<unknown>[] = startupReadRowsOf(
  ROW_RULES,
  STARTUP_READ_ROW_CONFIGS,
);

/** 起動期讀的全部：{@link STARTUP_READ_PLUGINS} 與 {@link STARTUP_READ_ROWS}。快照與待重啟的判定照這一份。 */
export const STARTUP_READERS: readonly NexusPlugin<unknown>[] = [
  ...STARTUP_READ_PLUGINS,
  ...STARTUP_READ_ROWS,
];

export interface RowClassEntry {
  /** 只會是 `next-thread` 或 `mount-restart`；`startup-read` 由 `ROW_RULES` 的 `reload` 決定。 */
  readonly class: Exclude<RowClass, 'startup-read'>;
  /** 要讀的人注意的一句；沒有就省略。`mount-restart` 一律要寫理由。 */
  readonly note?: string;
}

/**
 * 出貨清單（`cordis.yml`、`cordis.serve.yml`）每一列的分類，以列 id 為鍵。
 *
 * **起動期讀的那幾列不在這張表上**，它們由 {@link classOfRow} 照 `ROW_RULES` 的 `reload` 判。
 * 表上沒有的列（使用者 `insert` 進來的）一律當 `next-thread`：重讀會讓它掛上。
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
 * @param pluginName - 那一列解析出來的插件名；模組那一步就掉了的列沒有。
 */
export function classOfRow(id: string, pluginName: string | undefined): RowClass {
  if (
    pluginName !== undefined &&
    ROW_RULES.some((rule) => rule.reload === 'startup-read' && rule.pluginName === pluginName)
  ) {
    return 'startup-read';
  }
  return ROW_CLASSES.get(id)?.class ?? 'next-thread';
}
