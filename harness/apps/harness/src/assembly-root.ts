/**
 * 兩個入口（CLI 與 serve）共用的**組裝根**。
 *
 * `createCliAgent` 把一份 plugin 清單、模型、圍堵、落盤與標題接成一個可以跑的 agent；`cli.ts` 與 `serve-run.ts` 各自擁有
 * 輪迴圈與會話接線，但組裝只有這一份。它不放在 `cli.ts`：`cli.ts` 有 `main()`，只靠檔尾守衛才不會在被 import 時跑起來，
 * 而 patch 載進來的 plugin 若靜態 import `cli.js` 會卡在 unsettled top-level await、以 13 退出。
 *
 * 入口檔很薄，共用的開機邏輯住在這個沒有 main 的獨立模組。**方向只能是入口檔指向這裡**：這個模組不 import
 * `cli.ts` 也不 import `serve-run.ts`（`import type` 也不行）。
 */

import { basename, dirname, join, resolve } from 'node:path';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { PrunedMemorySaver } from './pruned-memory-saver.js';
import { ROW_RULES } from './plugin-row-rules.js';
import type {
  AgentLoopKind,
  ApprovalJudgeFactory,
  ApprovalPolicy,
  CommandRegistrationPoint,
  ProjectionRegistrationPoint,
  FeedbackService,
  HistoryShadowSink,
  HistorySource,
  ModelRoute,
  PluginEntry,
  PluginWarning,
  SessionEvent,
  SessionTelemetrySharingStatus,
  SpillStore,
} from '@nexus/core';
import type { ColdChildStore } from './background-cold.js';
import type { BackgroundParentPort, ModelChoice } from './background-subagents.js';
import { composeAttachSessions } from './session-attach.js';
import type { AttachSessions } from './session-attach.js';
import type { SessionLookupRegistrar } from './thread-sessions.js';
import type { ThreadProfile } from './embed/profile.js';
import type { HostToolsSlot } from './host-tools.js';
import { backgroundSubagentsPlugin } from './settings/background-subagents.js';
import { streamRetryOptionsOf } from './live-model-config.js';
import { LIVE_MODEL_ID, liveModelConfigSchema } from '@nexus/model';
import type { LiveModelConfig } from './live-model-config.js';
import { startupEntryMounted, startupRowConfig, startupSetting } from './settings/startup.js';
import { threadTitlePlugin } from './settings/thread-title.js';
import type { ThreadTitleConfig } from './settings/thread-title.js';
import {
  declaredEfforts,
  declaresOffEffort,
  findModelEntry,
  reasoningCannotBeOff,
  singleDigitModelIds,
  titleEffort,
} from '@nexus/model';
import type { ModelEntry } from '@nexus/model';
import { resolveDefaultModel } from './model-provider.js';
import { liveModelSourceOf } from './model-rows.js';
import type { LiveModelSource } from './model-rows.js';
import type { ModelSelectionPolicy } from './model-selection-policy.js';
import { threadTitleLlmPlugin, titleMaxOutputTokens } from './settings/thread-title-llm.js';
import type { AttachmentStore } from './attachment-store.js';
import type { ToolResultStashOptions } from './tool-result-stash.js';
import type { ThreadTitleLlmConfig } from './settings/thread-title-llm.js';
import { createSessionTitleLlm } from './session-title-llm.js';
import type { AttachSessionTitleLlm } from './session-title-llm.js';
import { labelMaxOutputTokens, turnLabelLlmPlugin } from './settings/turn-label-llm.js';
import type { TurnLabelLlmConfig } from './settings/turn-label-llm.js';
import { attachTurnLabels } from './turn-labels/turn-label-llm.js';
import type { TurnLabelAttachment } from './turn-labels/turn-label-llm.js';
import {
  MCP_CREDENTIALS_SERVICE,
  MCP_GUARD_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_POOL_SERVICE,
  MCP_SANDBOX_SERVICE,
} from '@nexus/tools';
import type { McpConnectionPool, McpCredentials } from '@nexus/mcp-pool';
import { ABSENT_HOST_BRIDGE, HOST_BRIDGE_SERVICE, type HostBridge } from '@nexus/host-bridge';
import type { HostCaller } from '@nexus/plugin-mcp';
import {
  AGENT_LOOP_KINDS,
  ApprovalPolicyController,
  type ApprovalPolicyValue,
  createHostServicesPlugin,
  SessionRegistry,
  deriveApprovalChannel,
  FS_SERVICE,
  type FsService,
  GIT_STARTER_SERVICE,
  WORKSPACE_CHANGES_SERVICE,
  type SessionLog,
  TokenAnchorBook,
} from '@nexus/core';
import {
  HARNESS_HOME_DIR_NAME,
  HARNESS_HOME_ENV,
  HARNESS_SESSIONS_DIR_NAME,
  harnessSessionsDir,
  resolveHarnessHome,
} from './harness-home.js';
import { canonicalize, canonicalizeExisting, isWithin } from './canonical-path.js';
import { LEGACY_ENV_FILES, legacyEnvFilesFor } from './launch-env.js';
import { DEFAULT_MAX_GOAL_ROUNDS, GOALS_SERVICE } from '@nexus/goal';
import type { GoalServices } from '@nexus/goal';
import { mcpHostRow } from './mcp-host-row-service.js';
import type { WorkspaceChanges } from '@nexus/plugin-workspace-changes';
import { assemblyDropErrorFor, createNexusAgent } from './agent-factory.js';
import { SHARED_WORKSPACE_PREFIX } from './thread-roots.js';
import type { GoalDriverPort, GoalRoundCap } from './goal-driver.js';
import type { AssemblyDrop } from './agent-factory.js';
import type { DelegationToolName, LoopAgent } from '@nexus/core';
import { isSandboxMode, SANDBOX_MODES, ContainedFilesystemBackend } from './contained-backend.js';
import { CONTAINED_FILESYSTEM, SANDBOX_MODE_SERVICE } from '@nexus/fs';
import {
  PERMISSION_PRESETS_PLUGIN_NAME,
  PERMISSION_PRESETS_SERVICE,
} from '@nexus/permission-presets';
import type {
  PermissionCatalog,
  DelegationNarrowing,
  PermissionNarrowing,
  PermissionPresetsService,
} from '@nexus/permission-presets';
import type { SandboxMode } from './contained-backend.js';
import type { CredentialService } from './credentials.js';
import { assertUsableMcpCredential } from './mcp-credential.js';
import type { ModelRequestGate } from './request-gate.js';
import { subagentDefinitionValidator } from './subagent-definition.js';
import { createModelSelectionHost, createModelSelectionPlugin } from './model-selection-host.js';
import { createMcpWaitingPlugin } from './mcp-waiting-host.js';
import { createSessionLedgerPlugin } from './session-totals-host.js';
import type { ModelSelectionHost } from './model-selection-host.js';
import { createFileReferencePlugin } from './file-references.js';
import { createGitStarter } from './git-sandbox.js';
import { createMcpGuardWrapper, createMcpSandboxWrapper } from './mcp-sandbox.js';
import { createSandboxModeAccess } from './sandbox-mode-access.js';
import { sharedReservedWrites } from './shared-reserved-writes.js';

/** 一次呼叫解析出來的東西。`prompt` 缺席即 REPL。 */
export interface CliInvocation {
  /** 一次性模式要問的那句話。省略即進 REPL。 */
  readonly prompt?: string;
  /** 用真實供應商而不是假模型。 */
  readonly live: boolean;
  /**
   * 真實磁碟上的可寫根。給了就換成有路徑圍堵的 Disk backend，省略即跑在 state 裡的
   * 虛擬 FS（`StateBackend`，不碰磁碟）。
   */
  readonly workspace?: string;
  /**
   * 這一次呼叫的圍堵強度。省略即 `workspace-write`——**設防的那一個是預設**。
   *
   * **只有給了 `--workspace` 才有意義**：沒給的時候根本沒有 `ContainedFilesystemBackend`，
   * 檔案落在基座的 `StateBackend` 裡，這一格一個位元組都影響不到。所以兩者不成對是
   * **錯誤**，不是無害的多餘（同 `--max-goal-rounds` 那條規矩）——收下來會變成一個
   * 看起來設過、實際上什麼都沒圍到的模式。
   *
   * 出廠 preset `workspace-write`：**可寫根之內的寫入在這一格底下是放行的**。
   * 要它不放行就切到 `read-only`。
   */
  readonly sandbox?: SandboxMode;
  /**
   * 核准政策的起始那一格（`ask`／`never`）。**只有續接會給，而且續接一定給**：從日誌最後一顆 `approval/policy` 讀回來（`recordedApprovalPolicy`），
   * 日誌沒記就是 `ask`。所以「給了沒有」同時就是「這是不是續接」，`permission-presets` 據此分辨新會話與續接。
   * **新會話不給**：核准的起始值由 `sandbox` 推（全開＝`never`，其他＝`ask`）。
   * 沒有對應的命令列旗標——切換的入口是 `/permission`。
   */
  readonly approvalPolicy?: ApprovalPolicyValue;
  /**
   * 會話日誌落盤的根目錄，**換位置用**。這一次的每一份日誌寫進它底下的一個 run 目錄；
   * 省略即 harness home 底下的 `sessions`（{@link harnessSessionsDir}）。
   *
   * **預設落盤**。
   * 目錄 `0700`、檔 `0600`。
   *
   * **關掉落盤不是這個旗標的事**，是清單上 `session-persistence` 那一列的 `disabled: true`。
   * 兩者同時給會當場拋，見 {@link assertPersistenceFlags}。
   */
  readonly sessionLog?: string;
  /**
   * 續接一個既有的 run 目錄——上一次 CLI 寫出來的那一個（預設在 harness home 的 `sessions` 底下）。
   *
   * **回來的是日誌上推得出來的**：沙箱模式、目標（授權打回 `disarmed`，要人 `/goal resume`）、
   * 計劃模式，以及對話——從日誌推回模型（見 `conversation-restore.ts`），不是把 checkpointer 落盤。**todo 沒有自己回來的
   * 狀態**：模型那一側沒有人讀 `todo/write` 重建它，模型是從推回來的對話裡那幾次 `todo_write` 記得它的。
   * （web 的清單面板讀它，但那是畫面，不進模型。）
   * 虛擬檔案系統與摘要器的會話歷史檔回不來——它們只在 graph state 裡。
   * 工具結果暫存回得來：它存在主機的私有目錄，續接用同一個 run 目錄當鑰匙。
   *
   * **不配 `--sandbox`**：模式從日誌來，兩個來源不管誰贏，另一個都是靜靜被丟掉——一個打了
   * `--sandbox read-only` 的人可能落在 `workspace-write` 裡。要換就接起來之後 `/permission`，
   * 那一次會記進日誌。**不配 `--session-log`**：續接就寫回那個目錄，給兩個等於兩個寫入
   * 目的地。
   */
  readonly resume?: string;
  /**
   * 一個 active 的目標沒達成時自己再開一輪。
   *
   * **CLI 預設關，而且那是一個決定不是保守**（serve 的預設是開，見下面）。我們的入口點擁有輪迴圈——**續行驅動器掛不掛，就是
   * 這個旗標**。
   *
   * **預設只有 CLI 關，serve 預設開**。CLI 用 `HEADLESS_APPROVALS`，
   * 要核准的工具被確定性拒絕，續行只會一再撞同一個拒絕空轉；serve 要核准時停下來等人，沒有
   * 這個問題。所以這個欄位在兩個入口的預設相反，旗標名同一個：CLI `--goal-driver` 開、
   * serve `--no-goal-driver` 關。
   *
   * 開著的時候有兩條硬上限，先到的那一條管：那個目標自己的 `max_goal_rounds`，與操作者給的那一條（下面的
   * `maxGoalRounds`，或 `goal-round-cap` 那一列）。「連續 N 輪沒進展就停」那條停損刻意沒做，理由在 `goal-driver.ts` 檔頭。
   */
  readonly goalDriver: boolean;
  /** `--composition`：換成組合模式，CLI 起一個組合行程、自己當葉子，插件經內核組裝。省略即預設路徑（Cordis 樹）。 */
  readonly composition?: true;
  /**
   * 命令列的 `--max-goal-rounds`：人每授權一次（建立或恢復目標），續行最多再排幾輪（每次授權重新起算，不比累計）。
   * 省略即沒給，這時 `goal-round-cap` 那一列有值就用它，那一列也關掉才只剩目標自己那一條。
   *
   * **它存在的理由是目標自己那條上限不歸操作的人管**：`nexus-plugin-goal` 的 `service.ts` 取
   * `request.maxGoalRounds ?? this.#defaultMaxGoalRounds`——`??` 不是 `Math.min`，所以
   * 模型在 `create_goal` 裡填的數字贏過組裝點給的預設。這一格是**模型改不動的那一個**，
   * 完整理由在 `goal-driver.ts` 檔頭。
   *
   * **沒開 `--goal-driver` 就給它是錯誤，不是無害的多餘**：它唯一的消費者是那支迴圈，
   * 收下來會變成一個看起來設過、實際上一輪都限制不到的上限。
   */
  readonly maxGoalRounds?: number;
  /**
   * 這一次呼叫的 agent 迴圈上限，單位是 LangGraph 的 super-step。
   *
   * **省略不等於內建預設**：省略之後由組裝點的三態決定
   * ——plugin 清單上 `recursion-limit` 那一列講了就用它的，連那一列都沒有才是
   * `DEFAULT_RECURSION_LIMIT`。**這個旗標在場時永遠贏過那一列**。
   *
   * **產品預設不動，這一格是給呼叫端明著傳的。** 100 是「跑掉了」的界線，對一般任務是對的
   * 校準；需要更長的呼叫端（Proteus 的 adapter）自己傳一個大的，那時那個數字出現在呼叫端
   * 的指令裡而不是沒有人設過。會隨部署變的選擇要改得動，一個 `DEFAULT_*`
   * 常數不算 configurability——**這一點由
   * `recursion-limit` 那一列滿足**，這個旗標是疊在它上面的一層。
   *
   * **它換算成幾個模型輪取決於組裝**：`模型輪數 = floor((recursionLimit − 1) / 每輪格數)`，
   * 每多一個帶 `beforeModel` 的 middleware 每輪就多一格。預設組裝是三格，所以 `500` ≈ 166 輪；
   * 多掛一個就變四格、≈ 124 輪。**一個固定的數字不是一個固定的輪數。**
   *
   * **不必配別的旗標**：它永遠有消費者（每一種組裝都有迴圈），不像 `--max-goal-rounds`。
   *
   * **配 `--resume` 是對的，而且每一次都要重給。** 它跟 `--sandbox` 相反：上限不記進日誌、
   * 也推不回來，只作用在這一次行程——所以續接時沒有「兩個來源誰贏」的問題，不給就是回到
   * 預設。別把它加進 `--resume` 的衝突檢查：Proteus 的 adapter 每個 phase 都是一次
   * `--resume` 呼叫，靠的就是每次重給。
   */
  readonly recursionLimit?: number;
  /**
   * `--history-source`：模型歷史從哪裡來，CLI 只收 `log`；程式化呼叫端（測試）才能給 `state`、`shadow`，見 `agent-factory.ts` 的 `historyFor`。
   * 同 {@link recursionLimit}，只作用在這一次行程，`--resume` 要重給。
   */
  readonly historySource?: HistorySource;
  /**
   * `--agent-loop`：驅動 middleware 的是 LangGraph 的圖還是 `@nexus/core` 的 native loop。
   * 省略即 `langgraph`。同 {@link recursionLimit}，只作用在這一次行程，`--resume` 要重給。
   */
  readonly agentLoop?: AgentLoopKind;
  /**
   * `--patch` 疊在出貨 `cordis.yml` 上的那幾層，照命令列順序（後面的蓋前面的）。
   *
   * **換掉整份清單這件事沒有旗標可以做**。要一棵完全不一樣的樹是 profile 的工作；
   * 低層嵌入方與測試走程式路徑（`createCliAgent`），不走旗標。
   */
  readonly patches?: readonly string[];
  /**
   * 把疊完的設定印出來就退出，一個 plugin 都不載。
   *
   * 印的是**啟動真的會掛的那一份**，而印它不需要把每一顆
   * plugin 都載起來（`renderConfigDump` 是純函式那條路）。
   */
  readonly dumpConfig: boolean;
  /**
   * 把疊完的 plugin 設定欄位規格表（JSON Schema）印出來就退出，一個 plugin 都不套用。
   * 跟 `--dump-config` 用同樣的幾層與 `--patch`，兩者互斥。
   */
  readonly dumpConfigSchema: boolean;
  /**
   * 只印出貨那一層的設定就退出，**不讀** home 覆寫檔與 `--patch`。
   * 它是設計來救「覆寫檔壞掉」的，壞掉的檔根本不會被解析。
   */
  readonly dumpDefaultConfig: boolean;
  /** 只印用法就退出。 */
  readonly help: boolean;
  /** 只印版本就退出。 */
  readonly version: boolean;
}

/**
 * `--sandbox` 那一格。
 *
 * **沒給 `--workspace` 就拋。** 那個組合底下沒有 `ContainedFilesystemBackend`——檔案落在
 * 基座的 `StateBackend` 裡，這道 fence 整個不在路徑上。靜靜收下的話，畫面上是「我設了
 * read-only」，實際上模型照樣想寫什麼寫什麼，而**一條測試都不會紅**（同 `--max-goal-rounds`
 * 那條規矩）。
 *
 * **認不得的模式名也拋。** 型別擋不住命令列上來的字串，落到 backend 那邊會變成「不是
 * `danger-full-access` 也不是 `read-only`」——於是靜靜地當成 `workspace-write`，那是誤放行。
 *
 * **兩個入口共用這一份**（`cli` 與 `serve`），所以用法那段話是傳進來的——同
 * `--session-log 不能在 --workspace 底下」那條檢查。兩份各寫一次的下場是有一天只有一邊擋。
 *
 * @param raw - 命令列上那串字，沒給就是 `undefined`。
 * @param workspace - `--workspace` 那一格，用來檢查兩者成對。
 * @param usage - 接在錯誤訊息後面的用法那段話（呼叫的入口各有一份）。
 * @returns 那個模式，或沒給時的 `undefined`（＝由 backend 用它的預設）。
 * @throws 沒配 `--workspace`，或模式名認不得——訊息接上用法。
 */
export function parseSandboxMode(
  raw: string | undefined,
  workspace: string | undefined,
  usage: string,
): SandboxMode | undefined {
  if (raw === undefined) return undefined;
  if (workspace === undefined) {
    throw new Error(
      `--sandbox 要配 --workspace：沒有 --workspace 的時候檔案跑在虛擬檔案系統裡，` +
        `圍堵那道 fence 根本不在路徑上，這個模式一個位元組都影響不到。\n\n${usage}`,
    );
  }
  const mode = raw.trim();
  if (!isSandboxMode(mode)) {
    throw new Error(
      `--sandbox 認不得 "${raw}"。認得的是 ${SANDBOX_MODES.join('、')}。\n\n${usage}`,
    );
  }
  return mode;
}

/**
 * `--agent-loop` 的值。兩個入口共用，理由同 {@link parseSandboxMode}。
 *
 * @param raw - 命令列上那串字，沒給就是 `undefined`。
 * @param usage - 接在錯誤訊息後面的用法那段話。
 * @returns 那個值，或沒給時的 `undefined`（＝`langgraph`）。
 * @throws 不是認得的值——訊息接上用法。
 */
export function parseAgentLoop(raw: string | undefined, usage: string): AgentLoopKind | undefined {
  if (raw === undefined) return undefined;
  const value = AGENT_LOOP_KINDS.find((kind) => kind === raw.trim());
  if (value === undefined) {
    throw new Error(
      `--agent-loop 只收 ${AGENT_LOOP_KINDS.join('、')}（拿到 ${JSON.stringify(raw)}）。\n\n${usage}`,
    );
  }
  return value;
}

/**
 * 解析會話日誌的根：`--session-log` 給了就是它，沒給就是 harness home 底下的 `sessions`
 * （{@link harnessSessionsDir}）。
 * 兩種都擋掉落在 `--workspace` 底下的情形。
 *
 * **歷史是基礎建設，不是 agent 的工作區**：日誌寫進可寫根底下的話，
 * 模型自己一個 `read_file` 就讀得到整份對話史，而且會把自己的日誌當成工作檔改掉。
 *
 * **預設值也要過這道檢查**：`--workspace ~`，或把 `NEXUS_AGENT_HOME` 指進工作區，預設的根就
 * 落在可寫根裡——跟指錯 `--session-log` 是同一個下場，只是使用者一個旗標都沒給。所以錯誤訊息
 * 點名的是路徑從哪來，並講出兩條出路。
 *
 * **只比字面，不 canonicalize**——同 `ContainedFilesystemBackend` 的取捨與同一個
 * 已知缺口（symlink 繞得過）。這裡擋的是順手指到工作區裡，不是惡意。serve 在這之前還有一道會解 symlink 與大小寫的
 * {@link assertLaunchPathsOutsideWorkspace}，預設的根落在工作區裡時先被那一道擋下；CLI 只有這一道。
 *
 * @param invocation - 解析出來的呼叫。
 * @param cwd - 相對路徑的解析基準。
 * @param env - 決定 harness home 落在哪（同 {@link resolveHarnessHome}）。
 * @returns 絕對路徑。
 * @throws 它落在 `--workspace` 底下。
 */
export function resolveSessionLogDir(
  invocation: Pick<CliInvocation, 'sessionLog' | 'workspace'>,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (invocation.sessionLog !== undefined) {
    return outsideWorkspace(invocation.sessionLog, invocation.workspace, cwd, '--session-log');
  }
  return outsideWorkspace(
    harnessSessionsDir(env),
    invocation.workspace,
    cwd,
    `預設的會話日誌目錄（${HARNESS_HOME_ENV} 或 ~/${HARNESS_HOME_DIR_NAME} 底下的 ${HARNESS_SESSIONS_DIR_NAME}）`,
    `用 --session-log 指到工作區外面，或把 ${HARNESS_HOME_ENV} 設到工作區外面。`,
  );
}

/**
 * 落盤關掉時兩個入口啟動印的那一行。
 * 一份，兩個入口共用：講的是同一列設定。
 */
export const SESSION_LOG_OFF_DISCLOSURE =
  '會話日誌：只在記憶體裡（行程結束就沒了；清單上 session-persistence 那一列沒掛上）';

/**
 * 落盤沒掛的時候（清單上 `session-persistence` 那一列 `disabled: true`，
 * 或設定驗不過而掉了），擋掉跟它矛盾的旗標。
 * 兩個入口共用。**訊息照成因分開講**：掉了的那一種把原因帶在訊息裡（啟動時那段警告要到組裝完才印，拋的這一刻
 * 還看不到），要改的是設定，不是 `disabled`。
 *
 * - **`--resume`**：續接答應呼叫端「這一次也接得回來」，而沒有落盤的話這一次一個位元組都不寫回去。
 * - **`--session-log`**：一個明說的旗標跟一份明說的設定互相矛盾。安靜地讓哪一邊贏都會
 *   讓人誤讀——使用者以為日誌在寫（或以為沒寫），實際上是另一回事。
 *
 * **排在解析任何日誌路徑之前**：關掉的時候日誌根根本不用，拿「不能落在工作區底下」擋人是誤擋。
 *
 * @param invocation - 解析出來的呼叫（serve 沒有 `resume`）。
 * @param mounted - 這一次清單上落盤那一列有沒有掛。
 * @param dropped - 那一列讀清單時掉了的原因（`startup-audit.ts` 的 `dropReasonsOf`）。**錯誤自己帶上**：這裡在組裝
 *   之前拋，啟動時那段警告要等組裝完才印，拋的這一刻還沒印出來。
 * @throws 關掉了卻給了其中一個旗標。
 */
export function assertPersistenceFlags(
  invocation: { readonly sessionLog?: string | undefined; readonly resume?: string | undefined },
  mounted: boolean,
  dropped: readonly string[] = [],
): void {
  if (mounted) return;
  const off =
    dropped.length === 0
      ? '清單上 `session-persistence` 那一列關掉了（`disabled: true`），這一次會話日誌只在記憶體裡'
      : `清單上 \`session-persistence\` 那一列掉了（${dropped.join('；')}），這一次會話日誌只在記憶體裡`;
  const fix =
    dropped.length === 0
      ? '把那一列的 `disabled` 拿掉（或寫成 `false`）'
      : '照上面的原因把設定改好';
  if (invocation.resume !== undefined) {
    throw new Error(
      `--resume 接不起來：${off}——接回來之後一個位元組都不會寫回去，下一次也接不到這一段。` +
        `要續接就讓那一列掛上：${fix}。`,
    );
  }
  if (invocation.sessionLog !== undefined) {
    throw new Error(
      `--session-log 跟設定矛盾：${off}，給了目錄也不會寫。` +
        `要落盤就讓那一列掛上：${fix}；要只在記憶體裡就別給 --session-log。`,
    );
  }
}

/**
 * `--workspace` 那一格解析出來的絕對根，沒給就是 `undefined`。
 *
 * **一份**：`--workspace` 解析成根只有這一支（{@link outsideWorkspace}、{@link createCliAgent}、續接的同工作區檢查都用它），
 * 各寫一次 `resolve(cwd, workspace)` 的下場是有一天只有一邊擋。
 *
 * @param workspace - `--workspace` 命令列上那串字，沒給就是 `undefined`。
 * @param cwd - 解析的起點。
 * @returns 絕對根，或沒給時的 `undefined`。
 */
export function resolveWorkspaceRoot(
  workspace: string | undefined,
  cwd: string,
): string | undefined {
  return workspace === undefined ? undefined : resolve(cwd, workspace);
}

/**
 * **「thread → 可寫根」**：只收 thread，回這條 thread 的可寫根（主機上的絕對路徑）；
 * `undefined` 是這條 thread 沒有圍堵。
 *
 * 可寫根是逐條 thread 的一格：serve 的 `createAgent` 與 CLI 每條 thread 組裝時問它一次，得到的值**同時**交給續接守衛
 * （`assertSameWorkspaceRoot`）與組裝點，兩邊才不會分岔。
 */
export type WorkspaceRootOf = (threadId: string) => string | undefined;

/**
 * **CLI 的實作**：每條 thread 一律是 `--workspace` 解析出來的那一個根。serve 不用這一支——serve 的可寫根由 `thread-roots.ts` 的
 * `createThreadPlacer` 逐條 thread 配（新 thread 配私有根）；
 * 測試接縫 `RunServeOptions.workspaceRootOf` 才會走到這一支的形狀。
 *
 * @param workspace - `--workspace` 命令列上那串字。
 * @param cwd - 解析的起點。
 */
export function launchWorkspaceRootOf(workspace: string | undefined, cwd: string): WorkspaceRootOf {
  return () => resolveWorkspaceRoot(workspace, cwd);
}

/**
 * 兩個日誌目錄旗標共用的那道檢查。**一份**，理由同 {@link resolveSessionLogDir} 的呼叫端。
 *
 * ## 啟動路徑的安全檢查都拿 `--workspace` 來比
 *
 * serve 新 thread 的可寫根是 home 底下的私有目錄，`--workspace` 是**所有 thread 都讀得到的唯讀共用區**。
 * 這些檢查擋的是「基礎建設的檔落進模型讀得到的地方」，判準是讀得到（讀取不受圍堵），不是寫得到，所以**比的是 `--workspace`**：
 * 共用區裡的檔每條新 thread 的模型都經 `/shared` 讀得到，舊 thread 還寫得動。私有根在 home 底下、是基底的子目錄，home 的狀態檔在每條私有根**外面**，
 * 反方向（home 落進私有根）不可能；基底本身與其他路徑的重疊另由 `thread-roots.ts` 的 `assertThreadRootsBaseSeparate` 擋。
 *
 * 呼叫點全表：
 *
 * | 檢查 | 呼叫點 | 比什麼 | 理由 |
 * | --- | --- | --- | --- |
 * | `assertLaunchPathsOutsideWorkspace` | `serve-run.ts` 的 `runServe` | 目前資料夾的 `.env`、home、home 的 `.env`、舊 `.env` ⇄ `--workspace` | 讀得到就洩漏 key 與金鑰；私有根的例外見它的檔頭 |
 * | `resolveSessionLogDir`（走本函式） | `serve-run.ts` 的 `runServe`、`cli.ts` | `--session-log`／預設日誌根 ⇄ `--workspace` | 日誌在共用區 ＝ 所有人讀得到整份對話史 |
 * | `loadConfigHashKey`（`session-header-metadata.ts`，走本函式） | `serve-run.ts` 的 `runServe`（直接一次、經 `createSessionHeaderMetadataResolver` 一次）、`cli.ts`（經 `resolveSessionHeaderMetadata`） | 設定雜湊鍵檔 ⇄ `--workspace` | **這三處是安全檢查，不是顯示用的** |
 * | `--resume` 的日誌路徑 | `cli.ts` | 續接的日誌 ⇄ `--workspace` | CLI 的可寫根是 `--workspace` |
 * | `assertPatchesOutsideWorkspace` | `runServe`、`runCli`、`plugin` | 每份 `--patch` ⇄ `--workspace` | 例外：判準是寫得到，不是讀得到；覆寫檔能換 MCP 的 `command`。不比新 thread 的私有根 |
 */
export function outsideWorkspace(
  path: string,
  workspacePath: string | undefined,
  cwd: string,
  subject: string,
  remedy = '',
): string {
  const directory = resolve(cwd, path);
  const workspace = resolveWorkspaceRoot(workspacePath, cwd);
  if (workspace === undefined) return directory;
  // 感知分隔符的那一支：`${workspace}${sep}` 在 `--workspace /` 時是 `//`，什麼都比不中。
  if (isWithin(workspace, directory)) {
    throw new Error(
      `${subject} 不能在 --workspace 底下（${directory} 在 ${workspace} 之內）。` +
        `會話日誌是基礎建設，不是 agent 的工作區——寫在可寫根裡，模型讀得到也改得動整份對話史。` +
        remedy,
    );
  }
  return directory;
}

/** {@link assertLaunchPathsOutsideWorkspace} 的參數。 */
export interface LaunchPathsCheck {
  /** `--workspace` 命令列上那串字，沒給就是 `undefined`（沒給就不檢查）。 */
  readonly workspace: string | undefined;
  /** 目前資料夾：相對路徑的基準，它的 `.env` 是真模型路徑讀的「專案」那一層。 */
  readonly cwd: string;
  /** 決定 harness home 落在哪（同 {@link resolveHarnessHome}）。 */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** 程式碼資料夾根目錄的舊 `.env`。省略即 `launch-env.ts` 的那一份（安裝樹沒有）；測試才傳。 */
  readonly legacyEnvFile?: string;
  /** 本模組所在的目錄，決定舊位置在哪、有沒有（`legacyEnvFilesFor`）；測試才傳。 */
  readonly moduleDir?: string;
}

/**
 * **serve 認得的 key 來源與 home 不能跟 `--workspace` 重疊**。
 * 有 `--workspace` 才檢查；重疊就拋，沒有逃生旗標。
 *
 * 檢的是這四個路徑，各自解到實際位置（symlink 與大小寫都解，見 `canonical-path.ts`）：
 *
 * - 目前資料夾的 `.env`，**存在才算**，不看 `--live`：同一個目錄下次帶 `--live` 重啟，就是這一份被讀。
 * - harness home 本身，**不論存不存在**：受管憑證檔、瀏覽器會話密鑰、所有人的附件、會話日誌的預設根都在裡面。
 * - home 的 `.env`，存在才算：home 不在工作區裡、它卻經 symlink 指進工作區的那一種。
 * - 程式碼資料夾根目錄的舊 `.env`，存在才算：不會被讀，但檔案還在的話裡面多半就是 key。
 *
 * **兩個方向都算重疊**：路徑在工作區之內、就是工作區、或包含工作區。工作區落在 home 裡，模型讀得到也改得動
 * home 的狀態檔——「歷史是基礎建設，不是 agent 的工作區」（{@link resolveSessionLogDir}）講的是同一件事。
 *
 * **只做 `realpath`，不開檔、不讀內容**：訊息裡只有路徑，不會出現任何值。`ELOOP`、`EACCES` 這類解不開的錯原樣往外拋，
 * 啟動失敗，訊息帶著錯誤碼。
 *
 * ## 為什麼要這道檢查（多人共用主機）
 *
 * 我們的 serve 是多人共用一台主機的內網機器人：任何一位使用者叫模型讀 `.env`，就拿到管理者的 key，所以啟動時檢查路徑重疊。
 * 讀取面經連結出根的由 backend 擋。只做 serve：CLI 是一個人在自己的
 * 終端機跑，跟模型對話的人就是 key 的主人；放在這裡，CLI 之後要用可以直接叫。
 *
 * ## 例外：私有可寫根落在 home 底下
 *
 * 這道檢查只比 `--workspace`。serve 的新 thread 另有一個可寫根（`<home>/thread-roots/thread-<雜湊>`，`thread-roots.ts`），
 * 它落在 home 底下——「兩個方向都算重疊」的理由「工作區落在 home 裡，模型就能改 home 的狀態檔」對它**不成立**：那條 thread 的 backend 根是它自己這個子目錄，
 * home 的狀態檔（`.credentials.yaml`、`sessions/`、`attachments/`、`serve.lock`、設定雜湊鍵檔、瀏覽器會話密鑰、metrics-token、plugin-journal）都在根**外面**；
 * `..` 被 backend 擋下，絕對路徑會被當成根底下的子路徑。基底寫死在 home 底下的 `thread-roots`（不開成設定列），所以 home 本身、home 的上層與
 * home 根目錄那一層的狀態檔不可能落進任何一條 thread 的根。
 *
 * **這道檢查不掃連結**：工作區或私有根裡指向 home 或 `.env` 的連結，要擋得掃整棵樹，而且連結可以在啟動之後才建。
 * 那一格歸 backend：`danger-full-access` 以外，讀寫都在 canonicalize 之後判落不落在根內，經連結落到根外的拒（`contained-backend.ts`）。
 *
 * @param check - 見 {@link LaunchPathsCheck}。
 * @throws 有任何一個路徑跟工作區重疊；或解路徑時遇到 ENOENT／ENOTDIR 以外的錯。
 */
export async function assertLaunchPathsOutsideWorkspace(check: LaunchPathsCheck): Promise<void> {
  const root = resolveWorkspaceRoot(check.workspace, check.cwd);
  if (root === undefined) return;
  const workspace = await canonicalize(root);
  const home = resolveHarnessHome(check.env);
  const configured = check.env[HARNESS_HOME_ENV];
  const homeSource =
    configured !== undefined && configured.trim().length > 0
      ? `${HARNESS_HOME_ENV}`
      : `預設的 ~/${HARNESS_HOME_DIR_NAME}`;
  const legacyEnvFiles =
    check.legacyEnvFile === undefined
      ? check.moduleDir === undefined
        ? LEGACY_ENV_FILES
        : legacyEnvFilesFor(check.moduleDir)
      : [check.legacyEnvFile];
  const candidates: readonly {
    readonly label: string;
    readonly path: string;
    readonly mustExist: boolean;
  }[] = [
    { label: '目前資料夾的 .env', path: resolve(check.cwd, '.env'), mustExist: true },
    { label: `harness home（${homeSource}）`, path: home, mustExist: false },
    {
      label: `harness home 的 .env（${homeSource}）`,
      path: resolve(home, '.env'),
      mustExist: true,
    },
    // 安裝樹沒有「程式碼資料夾根目錄」，這一格不列：否則 `/opt/.env` 這種不相干的檔會被當成舊檔去比對工作區。
    ...legacyEnvFiles.map((path) => ({
      label: '程式碼資料夾根目錄的舊 .env',
      path,
      mustExist: true,
    })),
  ];
  const seen = new Set<string>();
  const overlaps: string[] = [];
  for (const candidate of candidates) {
    const real = candidate.mustExist
      ? await canonicalizeExisting(candidate.path)
      : await canonicalize(candidate.path);
    // 同一個檔只點名一次：cwd 是程式碼根目錄時，目前資料夾的 `.env` 就是舊位置那一份。
    if (real === undefined || seen.has(real)) continue;
    seen.add(real);
    const relation =
      real === workspace
        ? '就是工作區'
        : isWithin(workspace, real)
          ? '在工作區之內'
          : isWithin(real, workspace)
            ? '包含工作區'
            : undefined;
    if (relation === undefined) continue;
    const where = real === candidate.path ? '' : `（實際位置 ${real}）`;
    overlaps.push(`- ${candidate.label}：${candidate.path}${where}，${relation}`);
  }
  if (overlaps.length === 0) return;
  const shown = workspace === root ? root : `${root}（實際位置 ${workspace}）`;
  throw new Error(
    `serve 起不來：下面這些跟 --workspace ${shown} 重疊。\n${overlaps.join('\n')}\n` +
      '工作區裡的檔模型都讀得到（讀取不受圍堵），而共用這台 serve 的每個人都能叫它讀：' +
      '落在裡面的 key、瀏覽器會話密鑰、所有人的附件與會話日誌，誰都拿得到。\n' +
      `出路（擇一）：把 .env 搬到工作區外面，或改在啟動環境 export 那些變數；把 ${HARNESS_HOME_ENV} 設到工作區外面；` +
      '或換一個不跟這些路徑重疊的 --workspace。',
  );
}

/**
 * **`--patch` 的檔不能落在工作區裡**：
 * CLI 與 serve 的舊 thread 改得到工作區，而覆寫檔能換掉 MCP 的 `command`，下次起動就以起它的帳號跑。
 *
 * 排在印設定之前：`--dump-config-schema` 會載入覆寫檔 `insert` 的模組。字面路徑、解開父目錄、解開到底三種位置都比，
 * 工作區裡的連結不論指到哪都算在裡面，工作區外的連結指進來也算；檔案不存在也照比。有 `--workspace` 才檢查。
 * 判準是寫得到，而且只比 `--workspace`，不看 serve 新 thread 的私有根。
 *
 * @param check - `--workspace` 那串字、相對路徑的基準、`--patch` 的路徑。
 * @throws 有任何一份落在工作區裡；或解路徑時遇到 ENOENT／ENOTDIR 以外的錯。
 */
export async function assertPatchesOutsideWorkspace(check: {
  readonly workspace: string | undefined;
  readonly cwd: string;
  readonly patches: readonly string[] | undefined;
}): Promise<void> {
  const root = resolveWorkspaceRoot(check.workspace, check.cwd);
  if (root === undefined || check.patches === undefined) return;
  const workspace = await canonicalize(root);
  for (const patch of check.patches) {
    const literal = resolve(check.cwd, patch);
    const real = await canonicalize(literal);
    const placed = join(await canonicalize(dirname(literal)), basename(literal));
    if (isWithin(root, literal) || isWithin(workspace, placed) || isWithin(workspace, real)) {
      throw new Error(
        `--patch ${patch} 不能在 --workspace 底下（實際位置 ${real}，工作區 ${workspace}）。` +
          '工作區可能被模型改動，覆寫檔能換掉 MCP 的 command，下次起動就以這個帳號跑。' +
          '把它搬到工作區外面，或換一個不包含它的 --workspace。',
      );
    }
  }
}

/** 假模型腳本寫出去的那個檔。測試靠它確認檔案真的落在 `--workspace` 指的目錄底下。 */
export const CLI_PROBE_FILE = '/cli.md';

/**
 * 組裝點傳給基座的那一句指引。**身分、persona 與工作目錄不在這裡**：
 * 那些是部署方的設定，住在出貨清單的 `system-prompt` 那一列，由 `@nexus/plugin-system-prompt` 排在它前後。
 * 這一句是指引，不是 persona，所以留在組裝點。
 */
const SYSTEM_PROMPT = 'When a step needs a tool, call it; do not just describe what you would do.';

/**
 * 這個組裝等不等得到答覆（`deriveApprovalChannel` 與 `FoldOptions.awaitsAnswer`）：CLI 與 serve 都有人在另一頭，兩個 loop 一樣。
 * 明著給，不從有沒有 checkpointer 推：native 不建 checkpointer，照推的話核准與問答會一起變成沒有管道。`langgraph` 下給 `true`
 * 卻沒有 checkpointer 時 fold 在組裝期拋，所以 checkpointer 哪天變成有條件，會當場紅，不會靜靜分岔。
 */
const AWAITS_ANSWER = true;

/**
 * 假模型在系統提示詞裡叫什麼（`{{model}}` 的值）。`ScriptedChatModel` 沒有型號，而嚴格插值不允許沒有值，
 * 所以替它定一個名字：夠明白地告訴讀日誌的人這一輪沒有真的模型。
 */
export const SCRIPTED_MODEL_NAME = 'scripted';

/**
 * 系統提示詞前後綴的 `{{cwd}}`：檔案工具的位址空間裡的根，**不是主機上的工作目錄**。
 * 理由見 `@nexus/plugin-system-prompt` 的檔頭；沒有 `--workspace` 時是基座的虛擬檔案系統，`/` 一樣是它的根。
 */
export const PROMPT_WORKING_DIRECTORY = '/';

/**
 * 續接時被收回預設組的那一行話（serve 的伺服器日誌與 CLI 的標準錯誤各留一行）。
 * 帶原本的兩個值與收成哪一組，部署方看得出為什麼這條對話的權限變了。
 *
 * @param narrowing - `start` 回報的收回。
 * @returns 一行給人看的話（不帶 thread id，呼叫端自己加前綴）。
 */
export function describePermissionNarrowing(narrowing: PermissionNarrowing): string {
  return (
    `日誌記的檔案政策 ${narrowing.fromSandbox}（核准 ${narrowing.fromApproval}）比權限表裡每一組都寬，續接時收回預設組 ` +
    `${narrowing.preset}（檔案政策 ${narrowing.toSandbox}、核准 ${narrowing.toApproval}）`
  );
}

/** 冷復活的背景子代理被收回沙箱的那一次（{@link CreateCliAgentSession.onDelegationNarrowed} 交給 serve／CLI 的事件）。 */
export interface DelegationNarrowedEvent extends DelegationNarrowing {
  /** 被收回的子代理的會話 id（它自己那份日誌的）。 */
  readonly sessionId: string;
}

/**
 * 冷復活的背景子代理被收回沙箱的那一行話（措辭比照 {@link describePermissionNarrowing}）。
 * **只講沙箱**：子代理的核准釘在 `never`，沒有動；**日誌也沒改**：它記的仍是委派當時那一格，實際跑的是收窄後的。
 *
 * @param event - 被收回的那一次。
 * @returns 一行給人看的話（不帶 thread id，呼叫端自己加前綴）。
 */
export function describeDelegationNarrowing(event: DelegationNarrowedEvent): string {
  return (
    `背景子代理 ${event.sessionId} 的委派快照記的檔案政策 ${event.fromSandbox} 比權限表裡每一組都寬，叫醒時收回預設組 ${event.preset}` +
    `（檔案政策 ${event.toSandbox}；核准不動，子代理的日誌也沒有改）`
  );
}

/**
 * 每個子代理、每個行程只留一次話：鍵是子代理日誌的會話 id（跨 thread 不重複）。閒置逐出之後重組不再重複。
 */
const warnedDelegationNarrowing = new Set<string>();

/** REPL 與一次性模式共用同一條對話——checkpointer 認的是這個 id。 */
export const THREAD_ID = 'cli';

/**
 * 續行那一行披露。**它是算出來的，不是常數**——因為它背後真的有一個旗標。
 *
 * {@link APPROVAL_DISCLOSURE} 的規矩是：披露背後有旗標就要是函式，不然畫面會說謊。`--goal-driver` **不動核准政策**
 * （`runCli` 照樣只傳 {@link HEADLESS_APPROVALS}），所以那一行仍是常數；這一行背後有旗標，所以是函式。
 *
 * **開著的時候要把上限講出來**，因為那是唯一擋得住這支迴圈的東西。不講的話，「模型自己
 * 又跑了三十輪」與「人問了三十次」在帳單上一模一樣而在畫面上沒有差別。
 *
 * **而上限有兩條，所以兩條都要講。** 目標自己那個 `max_goal_rounds` 是**模型填的**
 * （`service.ts` 的 `??`，還能用 `update_goal` 調高），操作的人設得動的是另一條（
 * `goal-round-cap` 那一列，CLI 的 `--max-goal-rounds` 贏過它）。只印其中一條的話，這一行就會變成上面那句自己警告過的謊話——
 * 只印目標那條會讓人以為有一個他控制得了的數字，只印操作者那條會讓人看不見模型可以在它底下自己挑一個更小的。操作者那條
 * 沒有時要**明著說沒有**，理由同上。操作者那條**每次建立或恢復目標重新起算**，也要講，不然人會以為那是一個目標一輩子的總數。
 *
 * **兩個入口的預設相反**：CLI 預設關、要 `--goal-driver` 才開；serve 預設開、要
 * `--no-goal-driver` 才關。所以「怎麼改成另一邊」那半句要看入口講，不然 serve 關著的時候這一行
 * 會叫人去加一個本來就是預設的旗標。
 *
 * @param on - 續行開著沒有。
 * @param roundCap - 操作者那條上限與它的來源；省略即沒有（那一列關掉、CLI 也沒給旗標）。
 * @param entry - 哪個入口；預設 CLI。
 * @param hasGoals - 這次組裝掛沒掛目標（`goal` 那一列，出廠停用）。沒掛時旗標開關都一樣：沒有目標可續。
 * @returns 那一行。
 */
export function formatGoalDriverDisclosure(
  on: boolean,
  roundCap?: GoalRoundCap,
  entry: 'cli' | 'serve' = 'cli',
  hasGoals = true,
): string {
  if (!hasGoals) {
    return '續行：沒有作用（goal 那一列沒掛，沒有目標可續；在 --patch 覆寫檔把它寫成 disabled: false 打開）';
  }
  const own = `目標自己的 max_goal_rounds（模型在 create_goal 填的，沒填就是 ${DEFAULT_MAX_GOAL_ROUNDS}）`;
  const limits =
    roundCap === undefined
      ? `上限只有一條——${own}；沒有操作者給的上限（goal-round-cap 那一列關著${entry === 'cli' ? '，也沒有給 --max-goal-rounds' : ''}）`
      : `上限兩條，先到的那一條管——${roundCap.source}給的 ${String(roundCap.limit)} 輪（每次建立或恢復目標重新起算），與${own}`;
  if (entry === 'serve') {
    if (!on) return '續行：關閉（--no-goal-driver；一輪結束就結束，要人再推）';
    return `續行：開啟（預設；目標沒達成時自己再開一輪；${limits}；--no-goal-driver 可以關掉）`;
  }
  if (!on) return '續行：關閉（一輪結束就結束，要人再推；--goal-driver 可以打開）';
  return `續行：開啟（目標沒達成時自己再開一輪；${limits}）`;
}

/**
 * 依這次呼叫建 model：都經清單上供應端那一列的 `model.provider@1`（`model-rows.ts`）。
 *
 * @param live - `--live` 時是 `live-model` 那一列的模型來源；沒帶 `--live` 是 `undefined`。
 * @returns 可以交給組裝點的 model。
 * @throws `--live` 但環境變數裡沒有 key——訊息指名缺哪一個，不 fallback（兩層 `.env` 在入口載入，見 `runCli`）。
 */
function createCliModel(
  live: LiveModelSource | undefined,
  credentials: CredentialService | undefined,
  plugins: readonly PluginEntry[],
  attachments: AttachmentStore | undefined,
  requestGate: ModelRequestGate | undefined,
): BaseChatModel {
  // **`--live` 是進 live 的唯一閘門**，不看選擇列（理由見 `model-provider.ts`）；沒帶它才由清單上的
  // `agent-default-model` 在清單上的供應端之間選：出貨值指的是清單上那一列腳本供應端 `cli-script`。
  if (live === undefined) return resolveDefaultModel(plugins);
  return live.create({
    credentials,
    overrides: {
      ...(attachments !== undefined && { attachments }),
      ...(requestGate !== undefined && { requestGate }),
    },
  });
}

export type NexusAgent = LoopAgent;

/** {@link createCliAgent} 的入口身分選項。**省略都是有意義的**：兩個入口各自只傳自己的那幾格。 */
export interface CreateCliAgentSession {
  /** `shadow` 時比對結果的去處，原樣轉給 `createNexusAgent`。serve 一台一份；CLI 一次行程一份。 */
  readonly historyShadow?: HistoryShadowSink;
  /**
   * 核准政策的 session 開關。[`serve-run.ts`](./serve-run.ts) 刻意不傳，維持預設的「有人在」——瀏覽器那端真的按得下去。
   * CLI 這條傳 {@link HEADLESS_APPROVALS}，因為它收不了核准決定。
   */
  readonly approvals?: ApprovalPolicy;
  readonly approvalJudge?: ApprovalJudgeFactory;
  /**
   * root 日誌的 seed：續接時上一個行程留下的事件（`--resume`）。
   * 省略即一份新日誌。serve 不傳：它的註冊表不是這裡建的（一條 thread 一份，在 `ThreadPump`），seed 經
   * `ThreadAgent.rootSeed` 交給 pump。
   */
  readonly rootSeed?: readonly SessionEvent[];
  /**
   * root 的 header 的 `parentSession`：分叉、或續接一條分叉出來的才給。遙測的識別屬性取自它。
   */
  readonly parentSession?: string;
  /**
   * 錨定估算的帳，原樣轉給 `createNexusAgent`。
   * **要跨 thread 借錨的入口傳**：serve 在起動期建一本、每條 thread 傳同一本，所以第二條 thread 的第一次借得到第一條的。
   * CLI 一個行程一個組裝，省略即這個組裝自己一本，行為相同。
   */
  readonly tokenAnchorBook?: TokenAnchorBook;
  /**
   * 樹上會話查找的登記面，原樣轉給 `createNexusAgent`：
   * 兩個產品入口經 `compatLayer` 從 `PluginTree.threadSessions` 帶進來；**省略就是沒有樹的組裝**，只有這一次組裝自己的
   * `registry.sessions`。
   */
  readonly sessionLookup?: SessionLookupRegistrar;
  /**
   * 行程級的 MCP 連線池，當宿主服務交給 MCP 那幾列：一份設定整台
   * 一份連線。**serve 傳**（起動期建一份、試組與每條 thread 傳同一份）；CLI 一個行程一個組裝，省略就是每列自己連。
   */
  readonly mcpPool?: McpConnectionPool;
  /**
   * 宿主服務的門面（`@nexus/host-bridge`）：對話行程傳監督行程有起宿主時建的那一個，每條 thread 的組裝交同一個；per-thread 的前台與對話行程的啟動試組傳不連線的試組門面（`mcp-trial-host-bridge.ts`）。
   * 省略＝沒有宿主（單行程 serve、CLI）；組裝點照樣以 `hostBridge` 交一個呼叫一律回 `host_absent` 的，插件不必分兩種情況讀。
   */
  readonly hostBridge?: HostBridge;
  /**
   * 這一次組裝時內核的列還沒起來（組合模式、橋還沒接上的啟動試組，`PluginTree.awaitingKernel`）：內核提供的 `permissionPresets` 取不到就
   * 不套起始值，不當錯。**只有啟動試組傳**；逐條 thread 的組裝省略，取不到就拒絕。
   */
  readonly kernelRowsPending?: boolean;
}

/**
 * 組出這次呼叫要用的 agent。
 *
 * **checkpointer 是 REPL 有沒有記性的全部**：一條 REPL 是一條連續對話，而對話狀態
 * 存在 checkpointer 裡、用 {@link THREAD_ID} 認領。自己在外面累積一個 messages 陣列
 * 等於把基座已經有的東西再實作一次。
 *
 * 回傳 model 是為了讓測試看得到送進去的 prompt。
 *
 * `dispose` 一路傳到 {@link runCli}——清單裡的 plugin 可能開了活資源（MCP 的 stdio 子行程是
 * 第一個），沒人收的話這支程式印完答案不會退出。
 *
 * **default backend 是組裝點的事，不是 plugin 的事**。`--workspace` 換掉的就是它：給了就跑在真實磁碟上、變更被圍堵在那個目錄之下；
 * 省略即 `StateBackend`——虛擬 FS 跑在 state 裡，完全不碰磁碟。**預設不碰磁碟是刻意的**：
 * 一個手動驗證工具不該因為忘了加旗標就動到誰的檔案。
 *
 * @param invocation - 這次呼叫解析出來的東西。
 * @param plugins - 已經載好的 plugin 清單。
 * @param cwd - `--workspace` 的解析基準，省略即行程的工作目錄。
 * @param session - 入口身分的選項，**具名傳**：省略有意義，見 {@link CreateCliAgentSession}。
 * @returns 組好的 agent、收掉它的方法，與它用的 model。
 * @throws 清單載入失敗、fold 前置條件不成立，或基座擋下這份組裝。
 */
export async function createCliAgent(
  invocation: Pick<
    CliInvocation,
    | 'live'
    | 'workspace'
    | 'sandbox'
    | 'approvalPolicy'
    | 'recursionLimit'
    | 'historySource'
    | 'agentLoop'
  > & {
    /**
     * 真實供應商的五個連線值。
     * 兩條產品路徑都傳：CLI 與 serve 在起動期從同一份清單解一次（serve 的這個函式一條 thread
     * 跑一次，只解在這裡的話設定寫壞要等到第一條 thread 才炸；起動期那一次也是啟動時印模型名
     * 的來源）。省略時從 `plugins` 解，給手上只有清單的呼叫端（測試、嵌入方）。
     *
     * **傳與不傳拿到的值一樣**——同一份清單、同一支 `startupRowConfig`。所以這一格的作用是
     * **不解第二次**，不是改變值；突變量過（2026-09-23）：拿掉 serve 傳下來的那一格，全樹照樣綠。
     * 「寫壞的設定在起動期就炸」由 serve 起動期那一次解析負責，那一條有測試
     * （`live-model-config.test.ts`）。
     *
     * **模型不從這一格建**：`--live` 的主模型、標題、模型選擇、背景子代理都經清單上 `live-model` 那一列的
     * `model.provider@1` 建（`model-rows.ts`），那一列綁的是它自己的設定。這一格給宿主在起動期讀的其餘幾格（重試、型錄查詢）。
     */
    readonly liveModel?: LiveModelConfig;
    /**
     * **這條 thread 的可寫根**：入口依「thread → 根」（{@link WorkspaceRootOf}）取得後明著交進來，
     * 組裝點用它建 backend、host 服務 `workspaceRoot`、`sandboxPolicy.rootDir`，並原樣從回傳值交回去（交付錨、檔案搜尋、header）。
     *
     * **選填，而且「鍵不在」時退回 `--workspace` 解析出來的根**（`resolveWorkspaceRoot(workspace, cwd)`）：手上只有 `--workspace` 的呼叫端
     * （測試、嵌入方、CLI）走這一條。**鍵在、值是 `undefined` 就是「這條 thread 沒有圍堵」，不退回**：
     * 「回 `undefined` 就是沒有圍堵」的語意在入口與組裝點之間不分岔——serve 一律明著傳這一格（連 `undefined` 也傳），
     * 所以續接守衛與組裝點拿到的永遠是同一個值。「這一格是逐條 thread 取得的」靠入口的接線測試守
     * （`workspace-root-per-thread.test.ts` 從 `runServe` 起量），不靠這裡的退回。
     */
    readonly workspaceRoot?: string | undefined;
    /**
     * **唯讀共用參考區的根**：只有這條 thread 有私有可寫根時才給，值是 `--workspace` 解析出來的根。
     * 組裝點把它以固定 `read-only` 掛在 `SHARED_WORKSPACE_PREFIX` 底下（`agent-factory.ts` 的 `sharedWorkspace`），並提供 host 服務
     * `sharedWorkspace`（前綴）給 `agent-instructions`、`sandbox-policy` 與 `fs` 把手。舊 thread、CLI 不給。
     * 落盤關掉的新 thread（可寫根是記憶體，`workspaceRoot` 明著是 `undefined`）照樣給。
     */
    readonly sharedWorkspaceRoot?: string;
    /**
     * **可寫根就是新 thread 讀的共用區**（舊 thread）：給了，圍堵 backend 對根目錄的指示檔與
     * 技能來源目錄一律拒絕變更（`shared-reserved-writes.ts`）。只有 serve 依 placer 給；CLI 沒有新 thread 讀共用區，不給。
     */
    readonly rootIsShared?: boolean;
    /**
     * 全機的模型請求並行閘：**只有 serve 給**，起動期建一份、每條 thread 的組裝
     * 共用同一份（名額是整台 serve 的，不是這條 thread 的）。對話、換模型別顆、背景子代理指定的模型、標題（含跟隨主路由的那顆）都從
     * 這一份取名額。省略＝不建閘（CLI、REPL、嵌入方與沒設 `maxConcurrentRequests` 的 serve）。
     */
    readonly requestGate?: ModelRequestGate;
    /**
     * 真實供應商的憑證服務：`runCli`／`runServe` 在起動期建一次
     * （載入兩層 `.env`、完整檢查受管檔），對話那顆與標題那顆都從它取 key，每次請求前解析。省略時退回啟動環境
     * （`process.env`），給手上沒有入口的呼叫端（測試、嵌入方）。
     */
    readonly credentials?: CredentialService;
    /**
     * LLM 標題那一列與標題上限，理由同 {@link liveModel}：
     * 兩條產品路徑在起動期解一次往下傳，serve 上那一列寫壞了就在 server 起來之前失敗，而不是等到第一條 thread。
     * 省略時從 `plugins` 解。**掛不掛不在這兩格**：那一列關掉時照樣由 `startupEntryMounted` 判。
     */
    readonly threadTitleLlm?: ThreadTitleLlmConfig;
    readonly threadTitle?: ThreadTitleConfig;
    /**
     * 每輪標籤（`turn-label-llm` 那一列，#3950）要的 home 與那一列的設定：主題清單與全機名額都在 home 底下，設定在起動期解一次，理由同 {@link threadTitleLlm}。
     * **只有 serve 傳**；省略就不掛（CLI 一次一人，沒有要統計的部署）。
     */
    readonly turnLabels?: { readonly home: string; readonly config: TurnLabelLlmConfig };
    /**
     * `plugins` 裡**哪幾個條目可以少掛**，原樣交給
     * `createNexusAgent`：這幾個條目組裝時自己的失敗只讓它掉，掉了哪幾個從回傳的 `dropped` 讀。兩條產品路徑拿
     * 必掛名單算（`startup-audit.ts` 的 `optionalEntriesOf`）。
     *
     * 組裝點在下面自己加的外掛**永遠不在這份裡**，理由見 `CreateNexusAgentOptions.optionalEntries`。省略即全有全無，
     * 給手搭清單的呼叫端。
     */
    readonly optionalEntries?: ReadonlySet<PluginEntry>;
    /**
     * 收不收插話，原樣交給 `createNexusAgent`。**只有 serve 開**：
     * CLI 一行一輪，沒有插話。
     */
    readonly stepInbox?: boolean;
    /**
     * 過大的工具結果暫存到主機的哪裡，原樣交給
     * `createNexusAgent`。兩條產品路徑在有會話日誌時傳：根從 `tool-result-stash` 那一列解、會話鑰匙是「續接時會回到
     * 同一個會話」的既有身分。省略就是記憶體暫存（沒有會話日誌的組裝、手搭的呼叫端）。
     */
    readonly toolResultStash?: ToolResultStashOptions;
    /** 附件儲存，原樣交給 `createNexusAgent`。只有 serve 傳；省略就不掛附件那條唯讀路由。 */
    readonly attachments?: AttachmentStore;
    /**
     * 工具結果外溢層的預算，原樣交給 `createNexusAgent`。
     * 從 `spill-policy` 那一列解；省略就是不掛。存處是上面的 `toolResultStash`，沒給它就不會外溢。
     */
    readonly spillPolicy?: { readonly maxInlineTokens: number };
    /** 設定裡沒停用的每一台 MCP server。只有 serve 傳，組裝點只在 per-thread 的對話行程交給 `createNexusAgent`。 */
    readonly configuredMcp?: ReadonlySet<string>;
    /** 照哪一份設定檔組，原樣交給 `createNexusAgent`。省略即 `full`。 */
    readonly profile?: ThreadProfile;
    /** 嵌入版的宿主頁工具，原樣交給 `createNexusAgent`。只有 serve 傳。 */
    readonly hostTools?: { readonly exempt?: readonly string[]; readonly timeoutMs?: number };
    /**
     * 背景續行子代理的上限：**給了就是背景續行，省略就是一次性**。
     * 從 `background-subagents` 那一列解。**只有 serve 傳**：REPL 一行一輪、一次性模式答完就退出，背景子代理做完沒有
     * 可以叫醒的一輪，結果就送不回來。
     */
    readonly backgroundSubagents?: {
      readonly maxActive: number;
      /** 重啟之前派出的背景子代理怎麼冷復活；省略＝這台沒落盤，不認得重啟之前的。只有 serve 傳。 */
      readonly cold?: ColdChildStore;
    };
    /**
     * 這個會話允許子代理挑哪些模型，原樣交給 `createNexusAgent`：
     * 組裝點在 root 日誌還沒有政策事件時把它寫進去。**只有 serve 傳**（新會話從設定取樣、續接讀日誌那一顆）。
     */
    readonly modelSelectionPolicy?: ModelSelectionPolicy;
  },
  plugins: readonly PluginEntry[],
  cwd: string = process.cwd(),
  {
    historyShadow,
    approvals,
    approvalJudge,
    rootSeed,
    parentSession,
    tokenAnchorBook,
    sessionLookup,
    kernelRowsPending,
    mcpPool,
    hostBridge,
  }: CreateCliAgentSession = {},
): Promise<{
  agent: NexusAgent;
  dispose: () => Promise<void>;
  model: BaseChatModel;
  /** 這條 REPL 的會話註冊表。root 那一份就是 {@link sessionLog}。 */
  sessions: SessionRegistry;
  sessionLog: SessionLog;
  commands: CommandRegistrationPoint;
  projections: ProjectionRegistrationPoint;
  /**
   * 把這條 thread 的**每一份**會話日誌接上遙測與 `sessions` 通道的參與者，一個口兩件事。
   * 見 {@link SessionsAttachment}。
   */
  attachSessions: AttachSessions;
  /**
   * 兩個口各自的原件，**只給要量單一消費者的測試**。
   * 兩個入口與手搭 `ThreadAgent` 一律走 {@link attachSessions}：`ThreadAgent` 上沒有這兩個，
   * 所以 serve 不可能少轉交其中一個。
   */
  attachTelemetry: (sessions: SessionRegistry) => (() => Promise<void>) | undefined;
  attachSession: (sessions: SessionRegistry, backgroundPort?: BackgroundParentPort) => () => void;
  telemetrySharing: SessionTelemetrySharingStatus | undefined;
  /** 評分與評語的規則。serve 那條交給 wire-handler；CLI 那條只用得到 `/feedback`（走命令面）。 */
  feedback: FeedbackService | undefined;
  /**
   * 每一輪的改動摘要，serve 交給 wire-handler 的兩條路由。**沒有 `workspace-changes` 那一列（CLI 不載 serve 專屬層、或被停用）
   * 或沒有工作區時是 `undefined`**——兩條路由對這三種成因的反應相同。
   */
  workspaceChanges: WorkspaceChanges | undefined;
  /**
   * 權限組合的目錄。有圍堵且 `permission-presets` 那一列掛上了才有；沒有時 wire 的 `permission.catalog` 回 `not_supported`、
   * `permissions` 投影缺席，web 藏起選單。
   */
  permissionPresets: { catalog(): PermissionCatalog } | undefined;
  /**
   * 續接時日誌記的沙箱模式比權限表裡每一組都寬，會話接上時會被收回預設組。
   * 沒有這件事是 `undefined`。**只是通知**：收回由權限組合的會話參與者在 `attachSessions` 時往 root 日誌寫，這裡的值讓 serve／CLI 留一行 warn。
   */
  permissionNarrowed: PermissionNarrowing | undefined;
  /**
   * 這一次組裝實際用的模型歷史來源（旗標 > 那一列 > 入口預設 `log`）。`log` 時 root 與子代理各從自己的日誌推；`shadow` 的比對只在 root，子代理那一份仍走 `state`。
   */
  historySource: HistorySource;
  /**
   * 訂閱「冷復活的背景子代理在讀回委派快照時被收回沙箱」。發生在組裝**之後**
   * （子代理被叫醒的那一輪），所以是訂閱而不是一格值；serve／CLI 各留一行 warn。同一個子代理在同一個行程裡只通知一次。沒有權限組合
   * （沒有圍堵）的組裝永遠不會觸發。回傳取消訂閱。
   */
  onDelegationNarrowed: (listener: (event: DelegationNarrowedEvent) => void) => () => void;
  /**
   * 使用者可以點名派的子代理（`subagent.list`）：`task` 實際收的那份。serve 交給 wire-handler。
   * 嵌入版設定檔不掛子代理，缺席。
   */
  subagentKinds: readonly { readonly name: string; readonly description: string }[] | undefined;
  /** root 的模型手上的委派工具，點名提示照它組字。跟 {@link subagentKinds} 同時有、同時缺席。 */
  delegationTool: DelegationToolName | undefined;
  /**
   * 這一次組裝的 goal 域，**沒掛時是 `undefined`**——出貨清單上有 goal，但一份 patch
   * 可以把那一列 `disabled: true` 關掉。兩條進入點都拿它去組 {@link goalDriverPort}。
   */
  goals: GoalServices | undefined;
  /**
   * `--workspace` 解析出來的絕對根，**沒給就是 `undefined`**。
   *
   * 回傳它是因為算它的地方（這個函式裡）與要用它的地方是兩個 scope：serve 把它交給
   * wire-handler 的讀檔路由當錨。**呼叫端不要再寫一次 `resolve(cwd, ...)`**，見
   * {@link resolveWorkspaceRoot}。
   */
  workspaceRoot: string | undefined;
  /**
   * 把 LLM 標題接到一份 root 日誌上，**沒有時是
   * `undefined`**：沒帶 `--live`，或清單上 `thread-title-llm` 那一列關掉了。
   *
   * 沒帶 `--live` 不掛是承重的：假模型的腳本是一格一格吃的，多出來的標題呼叫會吃掉主回覆的那一格。它也不另給
   * 一顆假模型——沒有人要讀一個假的標題。
   *
   * 接線同 {@link attachSessions}，交給呼叫端：CLI 接它那一份，serve 在 wire-handler 建 pump 的那一刻接。
   */
  attachTitle: AttachSessionTitleLlm | undefined;
  /**
   * 把每輪標籤接到一份 root 日誌上，**沒有時是 `undefined`**：沒帶 `--live`、沒給 `turnLabels`，或 `turn-label-llm` 那一列關掉了（出廠是關的）。
   * 理由同 {@link attachTitle}；接線也同它，serve 在 wire-handler 建 pump 的那一刻接。
   */
  attachTurnLabels:
    ((log: SessionLog, warn: (message: string) => void) => TurnLabelAttachment) | undefined;
  /** 這一次組裝掉了的可少掛條目；沒給 `optionalEntries` 時一律是空的。 */
  dropped: readonly AssemblyDrop[];
  /** 外掛在 `apply` 裡交出的警告，例如 MCP 連不上而照樣掛上。 */
  warnings: readonly PluginWarning[];
  /** 折進這次組裝的 `memory` 來源（`serve` 起動時檢查，`memory-source-check.ts`）。 */
  memorySources: readonly string[];
  /** 組裝之後外掛執行期交出的警告，例如 MCP 掉線重連的進度；回傳取消訂閱。印在哪由呼叫端決定。 */
  onWarning: (listener: (warning: PluginWarning) => void) => () => void;
  /** 會話參與者交給人看的話（`SessionSubject.notify`），依交出的順序；`attachSessions` 之後才有。原樣呈現。 */
  sessionNotices: () => readonly string[];
  /** 這一次組裝收不收插話，見 `stepInbox` 那一格。 */
  stepInbox: boolean;
  /** 這一次組裝的外溢存檔服務；**沒給工具結果暫存是 `undefined`**。見 `createNexusAgent` 回的那一格。 */
  spillStore: SpillStore | undefined;
  /** 這條 thread 的宿主頁工具插槽；**不是嵌入版就是 `undefined`**。見 `createNexusAgent` 回的那一格。 */
  hostTools: HostToolsSlot | undefined;
  /** 每會話模型選擇的組裝端；**沒帶 `--live` 是 `undefined`**（假模型沒有型錄）。 */
  modelSelection: ModelSelectionHost | undefined;
}> {
  const liveModel =
    invocation.liveModel ?? startupRowConfig(plugins, LIVE_MODEL_ID, liveModelConfigSchema);
  const subagentToolFilter = startupSetting(plugins, backgroundSubagentsPlugin).toolFilter;
  // `--live` 時模型與型錄都從 `live-model` 那一列取；那一列關掉或拿掉就在這裡拋，訊息指名它。
  const liveSource = invocation.live ? liveModelSourceOf(plugins) : undefined;
  // 型錄：`--live` 時是那一列的 `model.catalog@1`；沒帶時沒有 live 模型，查詢（數字切詞、子代理定義的驗證）照那一列的設定。
  const catalog = liveSource?.catalog ?? {
    defaultModelId: liveModel.modelId,
    models: liveModel.models,
  };
  const model = createCliModel(
    liveSource,
    invocation.credentials,
    plugins,
    invocation.attachments,
    invocation.requestGate,
  );
  // **標題模型是另一顆實例**：輸出上限換成標題那一列的，並表明用途，由 `createLiveModel` 決定要不要關推理
  // （`live-model.ts` 的 `LiveModelPurpose`）。`.env` 已經在入口（`runCli`／`runServe`）載入過了。
  const attachTitle =
    liveSource !== undefined && startupEntryMounted(plugins, threadTitleLlmPlugin)
      ? titleLlmFor(
          liveSource,
          liveModel,
          invocation.threadTitleLlm ?? startupSetting(plugins, threadTitleLlmPlugin),
          invocation.threadTitle ?? startupSetting(plugins, threadTitlePlugin),
          invocation.credentials,
          // 標題沒有自己的 modelId 時沿用主請求走的模型。
          { followMainRoute: true, requestGate: invocation.requestGate },
        )
      : undefined;
  const turnLabels = invocation.turnLabels;
  const attachLabels =
    liveSource !== undefined &&
    turnLabels !== undefined &&
    startupEntryMounted(plugins, turnLabelLlmPlugin)
      ? turnLabelLlmFor(
          liveSource,
          liveModel,
          turnLabels.config,
          turnLabels.home,
          invocation.credentials,
        )
      : undefined;
  // **channel 算兩次，輸入要同一組。** `ask_user_question` 與 `exit_plan_mode` 拿這裡算的這一份；核准閘門那一份
  // 由 `foldRegistry` 自己算（`fold.ts` 的 `foldApprovalChannel`）。兩邊都呼叫 `deriveApprovalChannel`，參數由同兩格算出：
  // `approvals.enabled`、`AWAITS_ANSWER`。輸入對不上時分岔的樣子是
  // 「核准擋得下來、問答還掛在那裡」。
  //
  // **它掛在這裡而不是出貨清單裡**：那份清單是一個設定檔，看不到這一次
  // 呼叫的 `approvals`。
  //
  // langgraph 停下來問人要靠存檔點接回，所以給 `PrunedMemorySaver`（只留最新存檔點的 `MemorySaver`）；native 在行程內
  // 等答覆，對話只從日誌推，不建。沒人可問的呼叫由那顆呼叫上的 `NO_HUMAN_INPUT` 判（`@nexus/core` 的 `human-input.ts`）。
  const checkpointer = invocation.agentLoop === 'native' ? undefined : new PrunedMemorySaver();
  const channel = deriveApprovalChannel({
    ...(approvals?.enabled !== undefined && { approvalsEnabled: approvals.enabled }),
    awaitsAnswer: AWAITS_ANSWER,
  });
  // **backend 只交給 `createNexusAgent`**：`submit_record` 與 `present` 從 `fs` 服務拿 `foldRegistry`
  // 折出來的那一個，就是 `write_file` 實際讀寫的那個。不要再另外交一份給 plugin——
  // 這一份是折前的，被路由的前綴上兩個工具會寫到兩個地方，**而且兩邊都會寫成功**。
  //
  // `undefined` 是「沒給 `--workspace`」，`createNexusAgent` 墊一顆 `TextOnlyStateBackend`。
  //
  // **模式是傳一個來源進去，不是一個字面值**：fence 逐次呼叫問一次，所以 `/permission` 換掉
  // 控制器那一格之後，下一次檔案變更就照新那格判（理由見 `SandboxModeSource`）。
  //
  // **一條 thread 一格**：`serve-run.ts` 一條 thread 呼叫一次 `createCliAgent`，這次呼叫的把手只認自己那一格。
  // 兩條 thread 共用同一格的話，一條 thread 的 `/permission read-only` 收緊到另一條 thread 的檔案工具上，
  // 而那是靜默的（見 `sandbox-mode.ts` 的模組註解）。
  // 鍵在就用它的值（`undefined` 也算：沒有圍堵）；鍵不在才退回 `--workspace`（見 `workspaceRoot` 選項）。
  const workspaceRoot = Object.hasOwn(invocation, 'workspaceRoot')
    ? invocation.workspaceRoot
    : resolveWorkspaceRoot(invocation.workspace, cwd);
  // 唯讀共用區：入口給了就掛。有私有可寫根時共用區是 `--workspace`；落盤關掉的新 thread 可寫根是記憶體（`workspaceRoot` 是 `undefined`），
  // 共用區照樣掛。舊 thread 與 CLI 不給。
  const sharedWorkspaceRoot = invocation.sharedWorkspaceRoot;
  if (workspaceRoot !== undefined) {
    for (const rule of ROW_RULES) {
      if (
        rule.workspaceRequired !== undefined &&
        !startupEntryMounted(plugins, { name: rule.pluginName })
      ) {
        throw new Error(rule.workspaceRequired);
      }
    }
  }
  const sandboxMode = createSandboxModeAccess(
    workspaceRoot === undefined ? (invocation.sandbox ?? 'workspace-write') : undefined,
  );
  // **核准政策的控制器建在這裡**，一條 thread 一格。`approvals.policy` 把它的來源交給閘門與升級工具，
  // `approvalPolicy` 服務把控制器本身交給 `approval-gate` 那一列去接日誌；**與 `approvals.enabled`（入口有沒有人在）是兩件事**。
  //
  // **起始值：續接用日誌記的，新會話由 `--sandbox` 推**（偏離，登記在 `harness/packages/nexus-plugin-permission-presets/src/index.ts` 檔頭第 1 條）：
  // 全開就是 `never`、其他是 `ask`。**續接的呼叫端一定會把 `approvalPolicy` 給滿**
  // （`cli.ts`、`serve-run.ts` 的合併：記著的，沒記就 `ask`）——否則一份只記了全開沙箱、沒記核准的舊日誌會在這裡被推成 `never`。
  const approvalPolicy = new ApprovalPolicyController(
    invocation.approvalPolicy ?? (invocation.sandbox === 'danger-full-access' ? 'never' : 'ask'),
  );
  /** 這次組裝 fold 完的 fs 把手與 `memory` 來源，`createNexusAgent` 回來之後才填；保留清單讀它們。 */
  const settled: { fs?: FsService; memorySources?: readonly string[] } = {};
  const backend =
    workspaceRoot === undefined
      ? undefined
      : // **grant 也從同一顆控制器認領**：升級工具把 grant 發在它身上（`sandbox-escalation.ts`），
        // fence 在被擋下時來這裡認領。給 fence 另一個 ledger 的話，核准了也認領不到。
        new ContainedFilesystemBackend({
          rootDir: workspaceRoot,
          mode: sandboxMode.source,
          grants: sandboxMode.grants,
          // 多人共用主機上的使用者工作區：別人的 0600 檔、0700 目錄讀不到不讓整次搜尋失敗。
          tolerateUnreadable: true,
          // 技能來源與記憶來源要 fold 完才知道，所以逐次讀下面填的 `settled`。
          ...(invocation.rootIsShared === true && {
            reservedWrites: () => sharedReservedWrites(settled.fs, settled.memorySources),
          }),
        });
  // **每會話模型選擇只在 `--live` 時有**：假模型沒有型錄可選。控制器由組裝點建、經 `createNexusAgent` 折進 root，
  // 同一個 host 回傳給呼叫端（serve 的 `model.catalog`／`model.select` 用它驗型錄）。
  const modelSelection =
    liveSource !== undefined
      ? createModelSelectionHost({
          live: liveSource,
          credentials: invocation.credentials,
          ...(invocation.attachments !== undefined && { attachments: invocation.attachments }),
          ...(invocation.requestGate !== undefined && { requestGate: invocation.requestGate }),
        })
      : undefined;
  const {
    agent,
    commands,
    projections,
    dispose,
    attachTelemetry,
    attachSession,
    telemetrySharing,
    feedback,
    services,
    dropped,
    warnings,
    onWarning,
    sessionNotices,
    stepInbox,
    spillStore,
    hostTools,
    subagentKinds,
    delegationTool,
    memorySources,
    historySource,
  } = await createNexusAgent({
    model,
    sessionOrigin: { cwd, ...(parentSession !== undefined && { parentSession }) },
    // 沒傳就在這裡按型錄建一本：fold 自己 new 的那本不認得哪些模型逐位切詞。
    tokenAnchorBook:
      tokenAnchorBook ??
      new TokenAnchorBook({ singleDigitModels: singleDigitModelIds(catalog.models) }),
    plugins: [
      // **組裝點的協作者排最前面**：ask-user、plan-mode、sandbox-policy 在自己的
      // `apply` 當下就讀，排後面它們會拿不到。載入是一趟到底的，不會回頭等。
      createHostServicesPlugin({
        channel,
        approvalPolicy,
        // 有宿主：MCP 連線在宿主那邊，這條 thread 只向它 `open` 一份綁定，不用連線池。
        // 沒有宿主：MCP 連線池，缺席＝每列自己連（CLI）。
        ...(hostBridge === undefined
          ? { [MCP_POOL_SERVICE]: mcpPool }
          : { [MCP_HOST_ROW_SERVICE]: mcpHostRow }),
        // 宿主服務的門面：一定有這一格，沒有宿主時呼叫回 host_absent。
        [HOST_BRIDGE_SERVICE]: hostBridge ?? ABSENT_HOST_BRIDGE,
        // MCP 設定裡的憑證引用：跟模型 key 同一份憑證服務、同一條規則；缺席＝寫了引用的列連不上。
        ...(invocation.credentials !== undefined && {
          [MCP_CREDENTIALS_SERVICE]: mcpCredentialsOf(invocation.credentials),
        }),
        // 唯讀共用區的前綴：缺席＝這條 thread 沒有共用區（舊 thread、CLI）。**與有沒有圍堵無關**：落盤關掉的新 thread 沒有圍堵、共用區照樣在。
        ...(sharedWorkspaceRoot !== undefined && { sharedWorkspace: SHARED_WORKSPACE_PREFIX }),
        // MCP 的沙箱包裝：缺席＝宣告了 sandbox 的列不連線。
        [MCP_SANDBOX_SERVICE]: createMcpSandboxWrapper(),
        // 沒宣告沙箱的 stdio 也跟著宿主行程走：缺席或包不了＝直接起。
        [MCP_GUARD_SERVICE]: createMcpGuardWrapper(),
        ...(workspaceRoot === undefined
          ? {}
          : {
              // **工作區根也是一格 host 服務**：`workspace-changes` 等要根的列在 `apply` 當下讀它，沒有就不合格。
              workspaceRoot,
              [GIT_STARTER_SERVICE]: createGitStarter(sandboxMode.source, workspaceRoot),
              fsContainment: CONTAINED_FILESYSTEM,
              sandboxPolicy: {
                thread: sandboxMode.thread,
                ...(invocation.sandbox !== undefined && { initialMode: invocation.sandbox }),
                rootDir: workspaceRoot,
                // 舊 thread 的保留清單：升級工具據它不對寫不進去的目標掛卡。
                ...(backend !== undefined && {
                  reservedReason: (target: string) => backend.reservedReason(target),
                }),
              },
            }),
      }),
      ...plugins,
      // **`@` 引用那一句跟圍堵同一個條件**：沒有工作區時不提供列檔，使用者插不出 `@` 路徑，檔案工具讀的也不是磁碟。
      ...(workspaceRoot === undefined ? [] : [createFileReferencePlugin()]),
      ...(modelSelection === undefined ? [] : [createModelSelectionPlugin(modelSelection)]),
      createSessionLedgerPlugin(),
      // 條件同下面的 `configuredMcp`：`single` 與命令列不會中途重試，沒有「再問一次」可說。
      ...((hostBridge as HostCaller | undefined)?.lateMount === true &&
      invocation.configuredMcp !== undefined
        ? [createMcpWaitingPlugin(invocation.configuredMcp)]
        : []),
    ],
    ...(modelSelection !== undefined && {
      modelSelection: modelSelection.controller,
      modelLimits: modelSelection.limitsOf,
      // 子代理定義的 `model`／`reasoningEffort` 在註冊那一刻對型錄驗；沒有每會話選擇（假模型）就沒有型錄，驗證函式走預設的全拒。
      validateSubagent: subagentDefinitionValidator(catalog.models),
    }),
    // 模型呼叫失敗的整次重打：首事件之前與之後共用 `retryPolicy` 這一份。只有真模型的 fetch 層與
    // `onFailedAttempt` 會回報失敗，腳本模型照給也無事發生。
    streamRetry: streamRetryOptionsOf(liveModel.retryPolicy),
    ...(backend !== undefined && { backend }),
    ...(sharedWorkspaceRoot !== undefined && { sharedWorkspace: { rootDir: sharedWorkspaceRoot } }),
    ...(invocation.recursionLimit !== undefined && { recursionLimit: invocation.recursionLimit }),
    ...(invocation.historySource !== undefined && { historySource: invocation.historySource }),
    ...(invocation.agentLoop !== undefined && { agentLoop: invocation.agentLoop }),
    ...(historyShadow !== undefined && { historyShadow }),
    ...((hostBridge as HostCaller | undefined)?.lateMount === true &&
      invocation.configuredMcp !== undefined && { configuredMcp: invocation.configuredMcp }),
    systemPrompt: SYSTEM_PROMPT,
    ...(invocation.profile !== undefined && { profile: invocation.profile }),
    ...(invocation.hostTools !== undefined && { hostTools: invocation.hostTools }),
    // **`--live` 時是 `live-model` 那一列的型號**，跟上面 `createCliModel` 讀的是同一份，兩邊不會漂移；
    // 假模型沒有型號，用 {@link SCRIPTED_MODEL_NAME}。
    systemPromptVariables: {
      model: invocation.live ? catalog.defaultModelId : SCRIPTED_MODEL_NAME,
      cwd: PROMPT_WORKING_DIRECTORY,
    },
    ...(checkpointer !== undefined && { checkpointer }),
    awaitsAnswer: AWAITS_ANSWER,
    ...(sessionLookup !== undefined && { sessionLookup }),
    approvals: { ...approvals, policy: approvalPolicy.source },
    ...(approvalJudge !== undefined && { approvalJudge }),
    ...(invocation.optionalEntries !== undefined && {
      optionalEntries: invocation.optionalEntries,
    }),
    ...(invocation.stepInbox === true && { stepInbox: true }),
    // 子代理的工具過濾：兩條產品路徑都讀，與背景續行無關，見 `settings/background-subagents.ts` 檔頭。
    ...(subagentToolFilter !== undefined && { subagentToolFilter }),
    ...(invocation.modelSelectionPolicy !== undefined && {
      modelSelectionPolicy: invocation.modelSelectionPolicy,
    }),
    // 沙箱控制器只在有圍堵時給：沒有 `--workspace` 就沒有沙箱參與者，快照與讀回無從做起（同上面的 sandbox-policy 條件）。
    ...(invocation.backgroundSubagents !== undefined && {
      backgroundSubagents: {
        maxActive: invocation.backgroundSubagents.maxActive,
        ...(invocation.backgroundSubagents.cold !== undefined && {
          cold: invocation.backgroundSubagents.cold,
        }),
        // 這個會話的授權清單：有政策才給，`subagent` 才多選模型的兩格與 `list_subagent_models`。
        ...(invocation.modelSelectionPolicy !== undefined && {
          modelSelection: {
            allowedModels: invocation.modelSelectionPolicy.allowedModels,
            rootModelId: catalog.defaultModelId,
            catalog: catalog.models,
          },
        }),
        // 背景子代理被指定模型時才用到：同一個端點、另一個型錄 id。沒連真實供應商就沒有別的模型可建。
        ...(liveSource !== undefined && {
          modelFor: liveSubagentModelFor(
            liveSource,
            invocation.credentials,
            invocation.requestGate,
          ),
        }),
        ...(workspaceRoot !== undefined && { sandbox: sandboxMode.delegation }),
      },
    }),
    toolMode: sandboxMode.source,
    ...(invocation.toolResultStash !== undefined && {
      toolResultStash: invocation.toolResultStash,
    }),
    ...(invocation.attachments !== undefined && { attachments: invocation.attachments }),
    ...(invocation.spillPolicy !== undefined && { spillPolicy: invocation.spillPolicy }),
  });
  sandboxMode.bind(services);
  settled.fs = services.get(FS_SERVICE);
  settled.memorySources = memorySources;
  // **權限組合的起始值**：向 `permission-presets` 那一列要（它提供、折進這條 thread 的 `permissionPresets` 服務），再對兩顆控制器
  // **靜默** `switchTo` 回來的值。**這時還沒有日誌接著**（`attachSessions` 在呼叫端），所以不寫事件，新會話日誌上 `sandbox/mode` 仍只有一顆；
  // 之後各參與者接日誌時才把起始值釘進去。
  //
  // 這一步的兩種錯（跟 `--sandbox` 矛盾、起始值對不上任何一組）是逐條 thread 的，包成以 `permission-presets` 為不能少掛條目的
  // `AssemblyDropError`：serve 試組、逐條 thread 與 CLI 三條路都照「那一列掉了 → 必掛」的方式記錄與轉換，內層訊息原樣保留。
  let permissionCatalog: PermissionCatalog | undefined;
  let permissionNarrowed: PermissionNarrowing | undefined;
  const delegationNarrowedListeners = new Set<(event: DelegationNarrowedEvent) => void>();
  const presets =
    workspaceRoot === undefined
      ? undefined
      : services.get<PermissionPresetsService>(PERMISSION_PRESETS_SERVICE);
  const startingMode = workspaceRoot === undefined ? undefined : sandboxMode.find();
  const rowsMissing = presets === undefined || startingMode === undefined;
  if (workspaceRoot !== undefined && !(rowsMissing && kernelRowsPending)) {
    if (presets === undefined) {
      await dispose().catch(() => {});
      throw new Error(
        `有 --workspace（檔案系統有圍堵），但 ${PERMISSION_PRESETS_SERVICE} 服務沒有折進這條 thread——` +
          'permission-presets 那一列沒有提供它（這條 thread 的圍堵事實沒有交到樹上，或那一列沒有起來）。',
      );
    }
    if (startingMode === undefined) {
      await dispose().catch(() => {});
      throw new Error(
        `有 --workspace（檔案系統有圍堵），但 ${SANDBOX_MODE_SERVICE} 服務沒有這條 thread——` +
          'sandbox-policy 那一列沒有提供它（這條 thread 的圍堵事實沒有交到樹上，或那一列沒有起來）。',
      );
    }
    try {
      const started = presets.start({
        // 這一次是怎麼開始的：沒有續接的日誌就是新會話；`--sandbox` 有給才算明確。
        //
        // **「新會話」看 `approvalPolicy` 有沒有給，不看 `rootSeed`**：`serve` 的註冊表是 pump 建的、不經這個工廠，
        // 它不傳 `rootSeed`；而兩條產品路徑的續接一律把 `approvalPolicy` 給滿（記著的，沒記就 `ask`），新會話一律不給。
        seed: {
          fresh: invocation.approvalPolicy === undefined,
          sandboxExplicit:
            invocation.approvalPolicy === undefined && invocation.sandbox !== undefined,
        },
        sandbox: startingMode.current,
        approval: approvalPolicy.current,
      });
      startingMode.switchTo(started.sandbox);
      approvalPolicy.switchTo(started.approval);
      permissionCatalog = started.catalog;
      permissionNarrowed = started.narrowed;
      // **冷復活的背景子代理讀回委派快照時過的上限**：背景子代理每一輪由 host 的 `enter` 走 `delegateFromLog`，快照是委派當下寫進它自己日誌的；
      // 部署方事後把全開從組合表拿掉，root 在續接時收回了，冷復活的子代理讀回的仍是全開。只看「表＋快照」，不讀 root 當下的狀態（快照在
      // 委派時拍、冷復活只重播）；讀回時收、**不寫子代理日誌**（多寫就多一個能移動 fence 的寫入處）。偏離登記在 `@nexus/plugin-permission-presets` 檔頭第 10 條。
      startingMode.setDelegationCeiling((recorded, log) => {
        const narrowing = presets.narrowDelegated(recorded);
        if (narrowing === undefined) return recorded;
        if (!warnedDelegationNarrowing.has(log.sessionId)) {
          warnedDelegationNarrowing.add(log.sessionId);
          for (const listener of delegationNarrowedListeners) {
            listener({ sessionId: log.sessionId, ...narrowing });
          }
        }
        return narrowing.toSandbox;
      });
    } catch (error) {
      await dispose().catch(() => {});
      throw assemblyDropErrorFor(plugins, PERMISSION_PRESETS_PLUGIN_NAME, error, dropped) ?? error;
    }
  }
  // 註冊表跟 agent 同壽命：REPL 是一條連續對話，`seq` 要跨輪連續才有意義。**subagent 的
  // 那些日誌也掛在它上面**，第一次有人要寫的時候才出生（見 `SessionRegistry` 的偏離）。
  const sessions = new SessionRegistry(THREAD_ID, rootSeed === undefined ? {} : { rootSeed });
  const sessionLog = sessions.root;
  // **這裡不替呼叫端接。** 這個工廠兩條路都在用，而 serve 那條不用這份 `sessionLog`——它一個
  // thread 一份，註冊表是 pump 建的。在這裡接等於幫 serve 接上一份永遠不會有事件的日誌，只送得出一筆
  // `shutdown`。但**接什麼、接的順序、怎麼收**定成 {@link AttachSessions} 一個口，呼叫端只剩「對哪一份
  // 註冊表接」這一個決定，不必各寫一份接線。
  const attachSessions = composeAttachSessions({
    attachTelemetry,
    attachSession,
  });
  return {
    agent,
    /** 這一次組裝實際用的模型歷史來源。`log` 時 root 與子代理各從自己的日誌推；`shadow` 只比對 root。 */
    historySource,
    dispose,
    model,
    sessions,
    sessionLog,
    commands,
    projections,
    attachSessions,
    attachTelemetry,
    attachSession,
    telemetrySharing,
    feedback,
    workspaceChanges:
      workspaceRoot === undefined ? undefined : services.get(WORKSPACE_CHANGES_SERVICE),
    // wire 的 `permission.catalog` 讀它：逐條 thread 的目錄（含這條 thread 的預設組，偏離登記在 `@nexus/permission-presets`）。
    permissionPresets:
      permissionCatalog === undefined ? undefined : { catalog: () => permissionCatalog },
    permissionNarrowed,
    onDelegationNarrowed: (listener) => {
      delegationNarrowedListeners.add(listener);
      return () => void delegationNarrowedListeners.delete(listener);
    },
    subagentKinds,
    delegationTool,
    goals: services.get<GoalServices>(GOALS_SERVICE),
    workspaceRoot,
    attachTitle,
    attachTurnLabels: attachLabels,
    dropped,
    warnings,
    memorySources,
    onWarning,
    sessionNotices,
    stepInbox,
    spillStore,
    hostTools,
    modelSelection,
  };
}

/**
 * 交給 MCP 那幾列的憑證服務：只要值，來源層不往外交。
 * 值先過 {@link assertUsableMcpCredential}：交出去的是修過頭尾的值，放不進 env 或 header 的就拋。
 *
 * @param credentials - 這次啟動的憑證服務。
 */
export function mcpCredentialsOf(credentials: CredentialService): McpCredentials {
  return {
    resolve: (name, use) => {
      const hit = credentials.resolve(name);
      return hit === undefined ? undefined : assertUsableMcpCredential(name, hit, use);
    },
  };
}

/**
 * 背景子代理被指定模型時建的那一顆：同一個端點、另一個型錄 id，指定了推理等級就送那一級（沒指定用那顆的 `defaultEffort`）。
 *
 * **要接全機的並行閘**：子代理的請求是並行請求的大宗（每個主對話最多 8 個背景子代理），漏接這一處，閘就管不到最會
 * 衝量的那一類。抽成具名函式，是為了它測得到（`request-gate-wiring.test.ts`）；`requestGate` 是**必傳的位置參數**，
 * 少寫在型別上就編不過（不給閘要明著傳 `undefined`）。
 *
 * @param live - `live-model` 那一列的模型來源。
 * @param credentials - 憑證服務。
 * @param requestGate - 全機的模型請求並行閘；`undefined`＝不限。
 */
export function liveSubagentModelFor(
  live: LiveModelSource,
  credentials: CredentialService | undefined,
  requestGate: ModelRequestGate | undefined,
): (choice: ModelChoice) => BaseChatModel {
  return (choice) =>
    live.create({
      modelId: choice.model,
      credentials,
      overrides: {
        ...(choice.effort !== undefined && { effort: choice.effort }),
        ...(requestGate !== undefined && { requestGate }),
      },
    });
}

/**
 * 標題送到某顆模型的推理等級與輸出上限。送出去的（`createLiveModel` 的 `effort`、`maxOutputTokens`）與
 * `session/title-llm-request` 記的（`reasoningEffort`、`maxTokens`）都出自這裡。
 *
 * @param entry - 這顆標題模型的型錄條目。
 * @param config - `thread-title-llm` 那一列。
 * @returns `effort` 缺席就是什麼都不送，紀錄上也沒有這個 key。
 */
function titleRequestOf(
  entry: ModelEntry,
  config: ThreadTitleLlmConfig,
): { readonly effort?: string; readonly maxTokens: number } {
  const effort = titleEffort(entry, config.reasoningEffort);
  return {
    ...(effort !== undefined && { effort }),
    maxTokens: titleMaxOutputTokens(config, reasoningCannotBeOff(entry)),
  };
}

/**
 * 起動時講一次的那一行：標題模型關不掉推理，又沒有等級可送（`thread-title-llm` 沒設 `reasoningEffort`、模型也沒寫 `defaultEffort`）。
 * 這時標題請求照端點預設的推理量跑，推理可能用完輸出上限。
 *
 * @param liveModel - `live-model` 那一列。
 * @param config - `thread-title-llm` 那一列。
 * @returns 那一行；不必講就 `undefined`（標題模型不在型錄裡也是，組裝時另有訊息）。
 */
export function titleReasoningWarning(
  liveModel: LiveModelConfig,
  config: ThreadTitleLlmConfig,
): string | undefined {
  const modelId = config.modelId ?? liveModel.modelId;
  const entry = findModelEntry(liveModel.models, modelId);
  if (entry === undefined || !reasoningCannotBeOff(entry)) return undefined;
  if (titleEffort(entry, config.reasoningEffort) !== undefined) return undefined;
  return (
    `[標題] 標題模型 "${modelId}" 關不掉推理，也沒有指定等級：標題請求照端點預設的推理量跑，` +
    `輸出上限 ${String(titleMaxOutputTokens(config, true))} token 可能被推理用完。` +
    '在 thread-title-llm 設 reasoningEffort，或在型錄那一筆寫 defaultEffort'
  );
}

/**
 * 這一次組裝的 LLM 標題。路由是 `live-model` 那一列的連線（一個組裝一條連線）加上實際走的那顆模型：
 * `thread-title-llm` 的 `modelId` 挑型錄裡的一筆，沒給就是 `live-model` 的預設模型；記進
 * `session/title-llm-request` 與 provider 標題的 `model`。
 *
 * @throws 標題挑的 `modelId` 不在 `live-model` 的型錄裡：指名 `thread-title-llm` 這一列與那個 id。
 */
function titleLlmFor(
  live: LiveModelSource,
  liveModel: LiveModelConfig,
  config: ThreadTitleLlmConfig,
  limits: ThreadTitleConfig,
  credentials: CredentialService | undefined,
  options: {
    readonly followMainRoute: boolean;
    /** 全機的模型請求並行閘：標題的請求也算一個名額，兩顆（預設的與跟隨主路由的）都要掛。 */
    readonly requestGate?: ModelRequestGate | undefined;
  } = { followMainRoute: false },
): AttachSessionTitleLlm {
  const requestGate = options.requestGate;
  const modelId = config.modelId ?? live.catalog.defaultModelId;
  const followedTitleModels = new Map<string, BaseChatModel>();
  const entry = findModelEntry(live.catalog.models, modelId);
  if (entry === undefined) {
    const known = live.catalog.models.map((each) => each.id).join('、');
    throw new Error(
      `thread-title-llm（#settings/thread-title-llm）的 modelId "${modelId}" 不在 live-model 的 models 型錄裡（型錄有：${known}）`,
    );
  }
  const effort = config.reasoningEffort;
  if (
    effort !== undefined &&
    !declaresOffEffort(entry) &&
    !declaredEfforts(entry).includes(effort)
  ) {
    throw new Error(
      `thread-title-llm（#settings/thread-title-llm）的 reasoningEffort "${effort}" 不是模型 "${modelId}" 宣告過的等級` +
        `（宣告過的：${declaredEfforts(entry).join('、') || '沒有'}）`,
    );
  }
  const own = titleRequestOf(entry, config);
  return createSessionTitleLlm({
    model: live.create({
      modelId,
      purpose: 'session-title',
      credentials,
      overrides: {
        maxOutputTokens: own.maxTokens,
        ...(own.effort !== undefined && { effort: own.effort }),
        ...(requestGate !== undefined && { requestGate }),
      },
    }),
    route: { provider: liveModel.baseUrl, model: modelId },
    maxTokens: own.maxTokens,
    ...(own.effort !== undefined && { reasoningEffort: own.effort }),
    config,
    limits,
    // 標題不在模型呼叫圖裡，SDK 層也不重試：自己吃同一份政策，不記日誌。
    retry: streamRetryOptionsOf(liveModel.retryPolicy),
    // **標題自己指定了模型就不跟**（`config.modelId`）；沒指定才沿用觸發它的那次主請求走的。
    // 主請求走預設、或路由不在型錄裡（續接的會話選過後來被拿掉的模型）時回 `undefined`，用上面預設那顆。
    ...(options.followMainRoute &&
      config.modelId === undefined && {
        follow: (mainRoute: ModelRoute) => {
          if (mainRoute.model === modelId) return undefined;
          const followedEntry = findModelEntry(live.catalog.models, mainRoute.model);
          if (followedEntry === undefined) return undefined;
          const request = titleRequestOf(followedEntry, config);
          let followed = followedTitleModels.get(mainRoute.model);
          if (followed === undefined) {
            followed = live.create({
              modelId: mainRoute.model,
              purpose: 'session-title',
              credentials,
              overrides: {
                maxOutputTokens: request.maxTokens,
                ...(request.effort !== undefined && { effort: request.effort }),
                ...(requestGate !== undefined && { requestGate }),
              },
            });
            followedTitleModels.set(mainRoute.model, followed);
          }
          return {
            model: followed,
            route: { provider: liveModel.baseUrl, model: mainRoute.model },
            maxTokens: request.maxTokens,
            ...(request.effort !== undefined && { reasoningEffort: request.effort }),
          };
        },
      }),
  });
}

/**
 * 這一次組裝的每輪標籤。模型照 `thread-title-llm` 的挑法（`modelId` 挑型錄裡的一筆，沒給是 `live-model` 的預設），推理等級照 `titleEffort`。
 *
 * **不掛 `requestGate`**：分類不佔主模型的請求名額，所以下一題的第一個字不等它；它自己的併發由全機名額（`maxConcurrent`）管。
 *
 * @throws `modelId` 不在型錄裡、或 `reasoningEffort` 不是那顆宣告過的等級（宣告了 `off` 的那顆不看這一格）：指名 `turn-label-llm` 這一列。
 */
export function turnLabelLlmFor(
  live: Pick<LiveModelSource, 'catalog' | 'create'>,
  liveModel: LiveModelConfig,
  config: TurnLabelLlmConfig,
  home: string,
  credentials: CredentialService | undefined,
): (log: SessionLog, warn: (message: string) => void) => TurnLabelAttachment {
  const modelId = config.modelId ?? live.catalog.defaultModelId;
  const entry = findModelEntry(live.catalog.models, modelId);
  if (entry === undefined) {
    const known = live.catalog.models.map((each) => each.id).join('、');
    throw new Error(
      `turn-label-llm（#settings/turn-label-llm）的 modelId "${modelId}" 不在 live-model 的 models 型錄裡（型錄有：${known}）`,
    );
  }
  const requested = config.reasoningEffort;
  if (
    requested !== undefined &&
    !declaresOffEffort(entry) &&
    !declaredEfforts(entry).includes(requested)
  ) {
    throw new Error(
      `turn-label-llm（#settings/turn-label-llm）的 reasoningEffort "${requested}" 不是模型 "${modelId}" 宣告過的等級` +
        `（宣告過的：${declaredEfforts(entry).join('、') || '沒有'}）`,
    );
  }
  const effort = titleEffort(entry, requested);
  const maxTokens = labelMaxOutputTokens(config, reasoningCannotBeOff(entry));
  const options = {
    model: live.create({
      modelId,
      purpose: 'session-title',
      credentials,
      overrides: { maxOutputTokens: maxTokens, ...(effort !== undefined && { effort }) },
    }),
    route: { provider: liveModel.baseUrl, model: modelId },
    config,
    maxTokens,
    ...(effort !== undefined && { reasoningEffort: effort }),
    retry: streamRetryOptionsOf(liveModel.retryPolicy),
    home,
  };
  return (log, warn) => attachTurnLabels(options, log, warn);
}

/**
 * 組出排程器要問域的那四件事。**兩條進入點共用這一個**。
 *
 * `log` 是 getter 不是值，因為 serve 那條路上日誌由 `ThreadPump` 建，而 port 要在 pump
 * 之前組好（pump 的建構參數就是它）。
 *
 * **`goals` 是這一次組裝的那一份**：由 `registry.services` 交出來，一次組裝一份。同一個 process 裡兩次組裝
 * 共用一份的話，一條 thread 的目標會被另一條 thread 的排程器讀到。
 *
 * @param goals - 這一次組裝的 goal 域；**沒掛就是 `undefined`**。
 * @param log - 讀那一份日誌；服務綁在它上面。
 * @param flush - 耐久檢查點。沒落盤時給一個 no-op。
 * @param warn - 排程器出事時說話的去處。
 * @param waitForChildren - 等背景子代理停下來。缺席＝不等（CLI、沒有背景 host 的組裝）。
 * @returns 排程器要問域的四件事。
 */
export function goalDriverPort(
  goals: GoalServices | undefined,
  log: () => SessionLog,
  flush: () => Promise<void>,
  warn: (message: string) => void,
  waitForChildren?: (signal?: AbortSignal) => Promise<boolean>,
): GoalDriverPort {
  return {
    // **查不到就是 `undefined`**：patch 把 goal 那一列關掉時這條路就沒有 goal 域，
    // 那時排程器安靜地什麼都不做。
    //
    // **這四格走會建立的 `serviceFor`**（lazy）：排程器問的時候這條 thread 已經有過一輪，建一次的成本與「接上日誌就建」同量級。
    // **逐出判斷的那一讀不在這裡**，見 {@link GoalDriverPort.armed}。
    goal: () => goals?.serviceFor(log()).get(),
    block: (ref, reason) => void goals?.serviceFor(log()).block(ref, reason),
    disarm: () => void goals?.serviceFor(log()).disarm(),
    pause: (ref) => void goals?.serviceFor(log()).pause(ref),
    // **不建立的讀法**（閒置逐出用）：沒被問過的日誌上沒有服務，就沒有人掛過授權，等價於「沒有武裝的目標」。見 `GoalServices.existingFor`。
    armed: () => {
      const goal = goals?.existingFor(log())?.get();
      return goal?.phase === 'active' && goal.activation === 'armed';
    },
    flush,
    warn: (message) => warn(`[續行] ${message}`),
    ...(waitForChildren !== undefined && { waitForChildren }),
    // **不經 `serviceFor`**：訂閱與種子都不該為一條沒碰過 goal 的 thread 觸發整份日誌的重播。
    onActivationChanged: (listener) => goals?.onActivationChanged(log(), listener) ?? (() => {}),
    currentActivation: () => {
      try {
        const goal = goals?.existingFor(log())?.get();
        return goal === undefined
          ? undefined
          : { goal: { id: goal.id, revision: goal.revision, activation: goal.activation } };
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * serve 每條 thread 交給 wire handler 的 `goalDriver` 工廠。
 *
 * 具名抽出來是為了讓轉呼有單元測試釘住：等背景子代理停下來在產品路徑上完全靠它把 `waitForChildren` 轉進
 * {@link goalDriverPort}；`serve-run.ts` 只剩「用它」。
 *
 * @param goals - 這一條 thread 自己那一次組裝的 goal 域。
 * @param warn - 排程器出事時說話的去處。
 * @param roundCap - 續行輪數上限的有效值與來源；沒設就不帶（排程器用預設）。
 * @returns wire handler 要的 `(log, flush, waitForChildren) => GoalDriverPort`。
 */
export function serveGoalDriver(
  goals: GoalServices | undefined,
  warn: (message: string) => void,
  roundCap?: GoalRoundCap,
): (
  log: () => SessionLog,
  flush: () => Promise<void>,
  waitForChildren?: (signal?: AbortSignal) => Promise<boolean>,
) => GoalDriverPort {
  return (log, flush, waitForChildren) => ({
    ...goalDriverPort(goals, log, flush, warn, waitForChildren),
    ...(roundCap !== undefined && { roundCap }),
  });
}
