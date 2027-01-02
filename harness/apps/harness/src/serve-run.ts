/**
 * 把 agent 掛上 HTTP，給 `web` 連。這支是 serve 的本體，沒有 main guard：入口是 `serve.ts`，
 * `front-process.ts`、`conversation-process.ts` 與測試都 import 這一支。
 *
 * **組裝跟 CLI 共用同一份**（`assembly-root.ts` 的 `createCliAgent`）：同一份預設 plugin 清單、同一個
 * `--live` 開關、同一個 `--workspace`。理由是這裡沒有新的組裝決定要做——「web 要跑
 * 哪些 plugin」與「CLI 要跑哪些 plugin」是同一個問題，而它的答案住在同一份清單上：出貨的
 * `cordis.yml`，疊上 `$NEXUS_AGENT_HOME/plugin-journal.jsonl` 折出來的那一層與 `--patch`。
 *
 * **一個 thread 一個 agent，關掉 server 時一起清。** `createNexusAgent` 回的
 * `dispose` 在這裡才真的有意義——這是一個長命的行程，漏了不會有任何錯誤訊息。**MCP 的連線不在這裡面**：
 * 整台 serve 一份連線池，一份設定一個 stdio 子行程，所有 thread 共用，關掉 server 時才收。啟動時另外先組一份、驗完就收，清單上哪一列壞了
 * 在開始聽之前就講，不等第一條 thread；那一次掉了的列，之後每條 thread 都直接算沒掛。
 *
 * 假模型下的限制與 CLI 的 REPL 一樣：`CLI_SCRIPT` 只有四輪，問到後面
 * `ScriptedChatModel` 會當場失敗而不是靜默重播。**那個失敗會以
 * `lifecycle failed` 上線**，所以瀏覽器那端看得到原因，不是一片空白。
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import {
  approvalPolicyOnResume,
  createHistoryShadowTally,
  errorChain,
  recordedSandboxMode,
  TokenAnchorBook,
} from '@nexus/core';
import type { AgentLoopKind, HistoryShadowTally } from '@nexus/core';
import { errorMessage } from './error-message.js';
import { HARNESS_VERSION } from './harness-version.js';
import { isThreadsPath, withoutEmbedPrefix } from './embed/profile.js';
import type { ThreadProfile } from './embed/profile.js';
import { headerFieldsOf, latestThreadOfLogin, ownerOfHeader } from './embed/thread-owner.js';
import type { ThreadOwner } from './embed/thread-owner.js';
import type { EmbedThreadOwner } from './embed/thread-owner.js';
import { singleDigitModelIds } from '@nexus/model';
import type {
  PluginEntry,
  ResumedStoredSession,
  SessionEvent,
  SessionLog,
  SessionRegistry,
  SessionStore,
} from '@nexus/core';
import { AssemblyDropError } from './agent-factory.js';
import {
  assertPersistenceFlags,
  parseAgentLoop,
  parseSandboxMode,
  formatGoalDriverDisclosure,
  goalDriverPort,
  serveGoalDriver,
  assertLaunchPathsOutsideWorkspace,
  assertPatchesOutsideWorkspace,
  resolveSessionLogDir,
  resolveWorkspaceRoot,
  SESSION_LOG_OFF_DISCLOSURE,
  describeDelegationNarrowing,
  describePermissionNarrowing,
  titleReasoningWarning,
} from './assembly-root.js';
import { resultClock } from './assembly-results.js';
import type { AssemblyResults } from './assembly-results.js';
import type { WorkspaceRootOf } from './assembly-root.js';
import { entryApprovalChannel } from './assembly-host.js';
import type { AssemblyRoot } from './assembly-host.js';
import type { NexusAssembly } from './cordis-root.js';
import { createLeafRoot } from './leaf-root.js';
import { LeafTree } from './leaf-tree.js';
import { createServerLog } from './server-log.js';
import { createSkillCatalog } from './skill-catalog-wire.js';
import type { ServerLog } from './server-log.js';
import { turnFailedFields, turnFailedMessage } from './turn-failed-log.js';
import { formatConversationRestore, restoreConversation } from './conversation-restore.js';
import { openJsonlSessionStore, projectKey, readSessionLogFile } from './jsonl-session-store.js';
import { createCompositionApprovalJudge } from './composition-approval.js';
import {
  createCompositionSessionStore,
  type SessionLogHandles,
  type SessionLogLink,
} from './composition-session-store.js';
import { createColdChildStore } from './background-cold.js';
import {
  isListedThread,
  isSubagentSessionHeader,
  readStoredSubagentSession,
  storedAccessOf,
} from './session-list.js';
import { ThreadFeed } from './thread-feed.js';
import { createThreadIndex, THREAD_INDEX_REVALIDATE_MS, touchingIndex } from './thread-index.js';
import { ThreadOrganization } from './thread-organization.js';
import {
  attachSessionPersistence,
  readColdSession,
  resumeClosingInterruptedTurn,
  SESSION_LOG_FORMAT_VERSION,
  sessionPersistencePlugin,
  SessionFormatUnsupportedError,
  SessionLogOffset,
  SessionNotFoundError,
} from '@nexus/core';
import type { StoredSessionHeader } from '@nexus/core';
import type { HostBridge } from '@nexus/host-bridge';
import { assertSameCwd } from './resume-guards.js';
import { TRIAL_HOST_BRIDGE } from './mcp-trial-host-bridge.js';
import { McpConnectionPool } from '@nexus/mcp-pool';
import { installLaunchProxy } from './http-proxy-boot.js';
import { createCredentialService } from './credentials.js';
import { processLaunchEnv } from './launch-env.js';
import { DEFAULT_LIVE_MODEL_ID, loadLiveLaunchEnv } from './live-model.js';
import type { LiveLaunch } from './live-model.js';
import type { SandboxMode } from './contained-backend.js';
import { ACCOUNTS_FILE } from './accounts/account-file.js';
import { createAccountRoutes, isAccountAuthPath } from './accounts/account-routes.js';
import type { AccountRoutes } from './accounts/account-routes.js';
import { ACCOUNT_AUDIT_FILE, openAccountAudit } from './accounts/account-audit.js';
import type { AccountAudit, LogDownloadRecord } from './accounts/account-audit.js';
import { AccountStore } from './accounts/account-store.js';
import { LoginRateLimit } from './accounts/login-rate-limit.js';
import { LoginSessions } from './accounts/login-sessions.js';
import { classifyBindHost } from './bind-address.js';
import { assertTrustedAuthority } from './request-trust.js';
import {
  assertProxySocketDirectory,
  clearStaleSocket,
  openSocketToProxy,
  parseSocketGroup,
} from './proxy-socket.js';
import { loadOrCreateBrowserSessionSecret } from './browser-session-secret.js';
import {
  createSessionHeaderMetadataResolver,
  hmacHashOf,
  loadConfigHashKey,
} from './session-header-metadata.js';
import { installFailLoud } from './fail-loud.js';
import type { FailLoudProcess } from './fail-loud.js';
import { forkAncestors, inheritedStashNames, withDeletedFallback } from './fork-stash.js';
import { createProcessShutdown, PROCESS_SHUTDOWN_TIMEOUT_MS } from './process-shutdown.js';
import { AttachmentStore, attachmentsRootOf } from './attachment-store.js';
import {
  assertThreadRootsBaseSeparate,
  verifyThreadRootsBase,
  createFixedThreadPlacer,
  createSharedRootLookup,
  createThreadPlacer,
  isThreadRootOf,
  resolveThreadRootsBase,
  SHARED_WORKSPACE_PREFIX,
} from './thread-roots.js';
import { HARNESS_HOME_ENV, resolveHarnessHome } from './harness-home.js';
import { acquireHomeLock } from './home-lock.js';
import { configuredMcpServers } from './host-mcp-servers.js';
import type { TryLock } from './kernel-file-lock.js';
import { createWebStaticHandler } from './web-static.js';
import { createWireHandler, SubagentSessionError } from './wire-handler.js';
import { forwardedFromClosingFront } from './forwarded-principal.js';
import {
  createFrontWireHandler,
  flushLiveThreadsOverSocket,
  statsThreadsOverSocket,
  threadAccessOverSocket,
  threadActivityOverSocket,
} from './front-wire.js';
import type { FrontDownlinks } from './front-downlinks.js';
import type { FrontForwarder } from './front-forward.js';
import type { FrontFeed } from './front-feed.js';
import {
  PluginFailureOutbox,
  wireFrontPluginFailures,
  type FrontPluginFailures,
} from './front-plugin-failures.js';
import { TurnFailureOutbox, type FrontTurnFailures } from './front-turn-failures.js';
import type { FrontPluginBindings } from './front-plugins.js';
import type { SupervisorClient } from './supervisor-client.js';
import type {
  EmbedStreamGuard,
  IdleSweepingWireHandler,
  ThreadForkSeed,
  WireAuth,
  WireHandler,
} from './wire-handler.js';
import { holdUnpersisted, type ControlledHandler } from './conversation-control.js';
import { parseCompressionFlags, startWireServer } from './wire-server.js';
import type { WireCompression, WireServer } from './wire-server.js';
import { runDumpConfigSchema } from './config-schema-dump.js';
import {
  composeDefaultEntries,
  loadDefaultPlugins,
  mcpDigestsOnDisk,
  prepareJournal,
  renderLayeredConfigDump,
  renderShippedConfigDump,
} from './plugin-config.js';
import {
  assemblyDropsOf,
  auditStartupEntries,
  describeDrop,
  describeWarnings,
  dropReasonsOf,
  optionalEntriesOf,
  StartupError,
  startupErrorFrom,
  startupWarning,
} from './startup-audit.js';
import { hostActor } from './plugin-change.js';
import { createFailureRecorder, failedRowsOf } from './plugin-failure-recorder.js';
import { describeKernelCut } from './plugin-host.js';
import { RowGaps } from './row-gaps.js';
import type { RowGap } from './row-gaps.js';
import type { FailureRecorder } from './plugin-failure-recorder.js';
import { PLUGIN_JOURNAL_FILE_NAME } from './plugin-journal.js';
import { accountPolicyPlugin } from './settings/account-policy.js';
import { accountSessionPlugin } from './settings/account-session.js';
import { browserSessionPlugin } from './settings/browser-session.js';
import { deliverableFilesPlugin } from './settings/deliverable-files.js';
import { createRequestGate } from './request-gate.js';
import type { ModelRequestGate } from './request-gate.js';
import { formatRipgrepDisclosure, ripgrepStatus } from './rg-path.js';
import { mcpGuardNotice } from './mcp-sandbox.js';
import {
  formatConversationSandboxStatus,
  productSandboxStatus,
  reportSandboxTo,
} from './tool-launcher.js';
import { LIVE_MODEL_ID, liveModelConfigSchema } from '@nexus/model';
import { startupEntryMounted, startupRowConfig, startupSetting } from './settings/startup.js';
import { STARTUP_READERS } from './plugin-row-classes.js';
import {
  createPluginSnapshotWriter,
  describeSnapshot,
  pluginSnapshotPath,
} from './plugin-snapshot.js';
import { createThreadPluginList } from './thread-plugin-list.js';
import { backgroundSubagentsPlugin } from './settings/background-subagents.js';
import { subagentModelSelectionPlugin } from './settings/subagent-model-selection.js';
import { assertAllowedModelsInCatalog, modelSelectionPolicyFor } from './model-selection-policy.js';
import { spillPolicyPlugin } from './settings/spill-policy.js';
import { resolveToolResultStashRoot, toolResultStashPlugin } from './settings/tool-result-stash.js';
import { toolTextPlugin } from './settings/tool-text.js';
import { launchToolResultStashSweep } from './tool-result-stash-sweep.js';
import { launchOrphanStagingSweeper } from './orphan-staging-sweep.js';
import { projectionFlushPlugin } from './settings/projection-flush.js';
import { threadTitlePlugin } from './settings/thread-title.js';
import { threadTitleLlmPlugin } from './settings/thread-title-llm.js';
import { turnLabelLlmPlugin } from './settings/turn-label-llm.js';
import { createTurnTopicStore, readTurnTopics } from './turn-labels/topic-list.js';
import { openLabelBackfill, threadFate } from './turn-labels/label-backfill-job.js';
import type { LabelBackfill } from './turn-labels/label-backfill-job.js';
import {
  createLabelBackfillRoutes,
  isLabelBackfillPath,
} from './turn-labels/label-backfill-routes.js';
import type { LabelBackfillRoutes } from './turn-labels/label-backfill-routes.js';
import { startBackfillSpool } from './turn-labels/label-backfill-spool.js';
import { turnLabelRegistry } from './turn-labels/turn-label-llm.js';
import { createConversationLogReader } from './conversation-search/conversation-log-reader.js';
import {
  createConversationSearchRoutes,
  isConversationSearchPath,
} from './conversation-search/conversation-search-routes.js';
import type { ConversationSearchRoutes } from './conversation-search/conversation-search-routes.js';
import { createTurnLabelRoutes, isTurnLabelPath } from './turn-labels/turn-label-routes.js';
import type { TurnLabelRoutes } from './turn-labels/turn-label-routes.js';
import { frontMcpAdminHost, type McpAdminHost } from './mcp-admin/mcp-admin-host.js';
import {
  createMcpAdminRoutes,
  isMcpAdminPath,
  mcpServerNames,
  type McpAdminRoutes,
} from './mcp-admin/mcp-admin-routes.js';
import { downlinkPlugin } from './settings/downlink.js';
import { startMemoryGauge } from './memory-gauge.js';
import { memorySourceWarnings } from './memory-source-check.js';
import { loadOrCreateMetricsToken, METRICS_TOKEN_FILE } from './metrics-token.js';
import { assertDistinctSecretFiles, loadOrCreateBearerTokenFile } from './bearer-token-file.js';
import { EMBED_IDENTITIES_FILE, EmbedIdentityTable } from './embed/identities.js';
import { EMBED_AUDIT_FILE, openEmbedAudit } from './embed/audit.js';
import type { EmbedAudit } from './embed/audit.js';
import { createEmbedLogin, EMBED_EXCHANGE_PATH, EmbedTicketStore } from './embed/login.js';
import type { EmbedderCredential, EmbedLogin } from './embed/login.js';
import { createEmbedSession, EMBED_SESSION_PATH, EmbedSessionCookies } from './embed/session.js';
import type { EmbedSession } from './embed/session.js';
import {
  createOpsEndpoints,
  isOpsPath,
  OpsMetrics,
  opsThreadGauges,
  surfaceOf,
} from './ops-endpoints.js';
import { StorageProbe } from './storage-probe.js';
import type { OpsEndpoints } from './ops-endpoints.js';
import type { MemoryGaugeDeps } from './memory-gauge.js';
import { createMemoryPressureWatch, pressureServeShape } from './memory-pressure.js';
import { memoryGaugePlugin } from './settings/memory-gauge.js';
import { threadDeletionStorePlugin } from './settings/thread-deletion-store.js';
import {
  DELETED_STORE_DIR_NAME,
  THREAD_DELETIONS_FILE,
  graceMsOfDays,
  runDeletionStartup,
  ThreadDeletions,
  threadDeletionPortFor,
} from './thread-deletion.js';
import { opsEndpointsPlugin } from './settings/ops-endpoints.js';
import { embedLoginPlugin } from './settings/embed-login.js';
import { loggerConsolePlugin } from './settings/logger-console.js';
import { attachmentImagesPlugin } from './settings/attachment-images.js';
import { compositionModeOn, PROCESS_MODELS, processModelPlugin } from './settings/process-model.js';
import { launchProcessModel, SUPERVISOR_RUN_DIR } from './process-launcher.js';
import type { CompositionLaunch } from './process-launcher.js';
import {
  HOST_SOCKET_FILE,
  mcpProbePlugins,
  mcpReportLines,
  startCompositionMcpReport,
  startMcpHostReport,
} from './per-thread-mcp-report.js';
import type { ProcessModel } from './settings/process-model.js';
import { hostToolsPlugin } from './settings/host-tools.js';
import { threadCapacityPlugin } from './settings/thread-capacity.js';
import { GOAL_ROUND_CAP_SOURCE, goalRoundCapPlugin } from './settings/goal-round-cap.js';
import type { GoalRoundCap } from './goal-driver.js';
import { turnTimeoutPlugin } from './settings/turn-timeout.js';
import type { TurnClock } from './turn-clock.js';
import { sessionReferencePlugin } from './settings/session-reference.js';
import type { SessionReferenceVisibility } from './session-reference.js';
import { threadSearchPlugin } from './settings/thread-search.js';
import { turnStatsPlugin } from './settings/turn-stats.js';
import { SessionReferenceCandidates } from './session-reference-candidates.js';
import { ThreadSearch } from './thread-search.js';
import type { TurnStats } from './turn-stats/turn-stats-query.js';
import { localStatsThreads, TURN_STATS_FILE, TurnStatsService } from './turn-stats/turn-stats.js';
import type { TurnStatsThreads } from './turn-stats/turn-stats.js';
import { formatTelemetryDisclosure } from './telemetry-disclosure.js';
import { sessionLogBudgetFromSetting } from './session-log-budget.js';
import type { SessionLogBudget } from './session-log-budget.js';
import { formatTracingDisclosure, readTracingDisclosure } from './tracing.js';

/** 預設 port。挑一個不常撞的，`--port` 蓋得掉。 */
export const DEFAULT_PORT = 8787;

export interface ServeInvocation {
  readonly live: boolean;
  readonly port: number;
  /** 綁這個本機位址（`--host`）：一個具體的 IP 字面值；省略就綁 `127.0.0.1`。 */
  readonly host?: string;
  /** serve 自己的 listener 走 TLS（`--tls-cert`／`--tls-key`）：路徑照使用者寫的、相對 cwd 的在啟動時才解析。 */
  readonly tls?: { readonly certFile: string; readonly keyFile: string };
  /**
   * 指名的非 loopback authority（`--trusted-host`，可給多次）：放在反向代理後面時，瀏覽器帶的 Host 是代理對外的名字，
   * 沒指名的一律 403。每條在解析時過 `request-trust.ts` 的 `assertTrustedAuthority`。
   */
  readonly trustedHosts: readonly string[];
  /**
   * 改聽這個 Unix socket、不綁 port（`--unix-socket` 配 `--socket-group`）：只讓反向代理連進來，見 `proxy-socket.ts`。
   * 有它就一定有 {@link publicUrl}：socket 沒有瀏覽器開得到的來源，網址只能印公告的那一個。
   */
  readonly unixSocket?: { readonly path: string; readonly group: number };
  /**
   * 瀏覽器實際開的網址（`--public-url`），補成 `/` 結尾：只決定啟動時印的網址，不放行任何 authority、不影響路由與 cookie。
   * 省略就印 serve 自己的來源。
   */
  readonly publicUrl?: string;
  /** gzip 壓縮：只在 `--compression gzip` 時有值；省略就是不壓。 */
  readonly compression?: WireCompression;
  readonly workspace?: string;
  /** 見 `assembly-root.ts` 的 `CliInvocation.sandbox`。**兩個入口共用同一個旗標名、同一份驗證、同一個預設**。 */
  readonly sandbox?: SandboxMode;
  /** 見 `assembly-root.ts` 的 `CliInvocation.patches`。**兩個入口共用同一個旗標名、同一份驗證、同一份疊加。** */
  readonly patches?: readonly string[];
  /** 見 `assembly-root.ts` 的 `CliInvocation.sessionLog`：換位置用，省略即 harness home 底下的 `sessions`。 */
  readonly sessionLog?: string;
  /** 見 `assembly-root.ts` 的 `CliInvocation.agentLoop`。**兩個入口共用同一個旗標名、同一份驗證。** */
  readonly agentLoop?: AgentLoopKind;
  /** 見 `assembly-root.ts` 的 `CliInvocation.goalDriver`。**兩個入口共用同一個旗標名；預設不同**：serve 開、CLI 關。 */
  readonly goalDriver: boolean;
  /** 見 `assembly-root.ts` 的 `CliInvocation.dumpConfig`。**兩個入口印的是同一份設定**。 */
  readonly dumpConfig: boolean;
  /** 見 `assembly-root.ts` 的 `CliInvocation.dumpConfigSchema`。**兩個入口印的是同一份規格表**。 */
  readonly dumpConfigSchema: boolean;
  /** 見 `assembly-root.ts` 的 `CliInvocation.dumpDefaultConfig`。**兩個入口印的是同一份出貨設定**。 */
  readonly dumpDefaultConfig: boolean;
  readonly help: boolean;
  /** 只印版本就退出。 */
  readonly version: boolean;
  /** `--process-model`：省略就照 `#settings/process-model` 那一列。`single` 由啟動器拒絕，見 `process-launcher.ts`。 */
  readonly processModel?: ProcessModel;
}

const USAGE = `用法：
  pnpm --filter @nexus/harness run serve [選項]

選項：
  --live               換成真實供應商（預設 ${DEFAULT_LIVE_MODEL_ID}），需要 API key
  --patch <file>       把這個 patch 檔疊在出貨的 cordis.yml 上（可以給多次，後面的蓋前面的）
                       另一層是變更紀錄 $NEXUS_AGENT_HOME/plugin-journal.jsonl（用 plugin 寫入口改），它排在 --patch 之前
  --dump-config        把三層疊完的 plugin 設定印出來就退出（不開 server、不載 plugin）
  --dump-config-schema 把疊完的 plugin 設定欄位規格表（JSON Schema 2020-12）印出來就退出（不開 server）
                       標準輸出只有那份 JSON，診斷走標準錯誤；有任何一列轉不完整（或載不起來）退出碼是 1
                       停用的列也收。不能配 --dump-config
  --dump-default-config
                       只印出貨那一層的設定就退出（不開 server）：不讀 $NEXUS_AGENT_HOME 的變更紀錄，也不收 --patch
                       覆寫檔壞了連 --dump-config 都印不出來時，用它拿一份對照
                       不能配 --dump-config、--dump-config-schema 或 --patch
  --workspace <dir>    新 thread 的唯讀共用區，舊 thread 的可寫根（省略即虛擬檔案系統）
  --sandbox <mode>     圍堵強度：read-only｜workspace-write｜danger-full-access
                       預設 workspace-write（可寫根之內放行）；要配 --workspace
                       danger-full-access 出廠的權限表沒有，要先在表裡加回那一組，否則起不來
  --session-log <dir>  把會話日誌改寫到這個目錄
                       （預設 $NEXUS_AGENT_HOME/sessions，沒設就是 ~/.nexus-agent/sessions）
                       要完全不落盤，在 patch 裡把 session-persistence 那一列寫成 disabled: true
  --agent-loop <langgraph|native>
                       驅動 middleware 的迴圈（預設 langgraph）；native 會停下來問人，沒人可問的呼叫（invoke、子代理那一層）照沒有管道回絕
  --port <n>           監聽的 port，預設 ${DEFAULT_PORT}
  --host <ip>          綁這個本機位址（只收具體的 IPv4／IPv6 字面值，預設 127.0.0.1）；內網直連用，不架反向代理
                       0.0.0.0、:: 這類 wildcard 一律拒；不是 loopback 的位址要配 --tls-cert 與 --tls-key，否則起不來
                       綁定的那個 IP 在任何 port 都放行為 Host；不能配 --unix-socket
  --tls-cert <file>    PEM 憑證鏈（要配 --tls-key）：給了 serve 自己走 HTTPS，換到的 cookie 帶 Secure
  --tls-key <file>     PEM 私鑰、不能加密（要配 --tls-cert）
                       憑證或私鑰讀不到、空檔、不成對，serve 在綁 port 之前就拒絕啟動，不會退回明文；憑證由內網 CA 簽發，換憑證要重啟；不能配 --unix-socket
  --trusted-host <host[:port]>
                       放在反向代理後面時，瀏覽器看到的 authority（可以給多次）；沒指名的非 loopback Host 一律 403
                       帶 port 的只認那個 port，不帶的認任何 port
  --public-url <url>   瀏覽器實際開的網址（例如 https://app.example/nexus/），啟動時印的網址用它
                       只是公告：放行要另外給 --trusted-host
  --unix-socket <path> 改聽這個 Unix socket、不綁 port，只讓同主機的反向代理連進來；不能配 --port，要配 --socket-group 與 --public-url
                       socket 所在目錄要是 serve 的使用者自己的、群組是 --socket-group、rwx 權限恰好 750 或 710，否則起不來
  --socket-group <gid> 代理所在群組的數字 gid（例如 getent group nginx 的第三欄）
  --compression <mode> none｜gzip，預設 none（不壓）。gzip：網頁 bundle、CSS 與 JSON 回應在瀏覽器支援時壓縮再送；
                       SSE 下行與帶 content-range 的回應照原樣送
  --compression-level <0-9>
                       gzip 等級，預設 1
  --compression-threshold <bytes>
                       已知長度小於這個位元組數就不壓，預設 1024；
                       目前只對自帶 content-length 的回應有效
  --no-goal-driver     關掉自動續行：一個 active 的目標沒達成時，預設會自己再開一輪
                       （上限是那個目標自己的 max_goal_rounds）；關掉之後一輪結束就結束
  --goal-driver        明講要開（預設就是開；與 --no-goal-driver 不能一起給）
  --process-model <per-thread>
                       per-thread：監督行程起一個前台、每條 thread 一個行程，只在 Linux
                       省略就照設定列 #settings/process-model：出貨是 per-thread 加組合模式（Linux）；macOS 原生改走單一
                       組合行程加宿主，只給開發與試用；其他平台停下
  --help               印這段話
  --version            印這個 harness 的版本就退出

環境變數：
  ${HARNESS_HOME_ENV}  瀏覽器會話密鑰所在的 harness home（預設 ~/.nexus-agent）

啟動時印出的網址不帶登入憑證，打開之後用帳號登入（帳號用 nexus-account add 建）。
網頁要先 build（pnpm build）。按 Ctrl-C 結束——收線時會把每個 thread 的 agent 一起清掉。`;

/**
 * `--public-url` 的值：只收 http(s)、不帶帳密、query 與片段的絕對網址，路徑補成 `/` 結尾。
 *
 * @throws 不是這個形狀；訊息接著印用法。
 */
function parsePublicUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`--public-url 要給絕對網址，收到 "${raw}"。\n\n${USAGE}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`--public-url 只收 http 或 https，收到 "${raw}"。\n\n${USAGE}`);
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error(`--public-url 不能帶帳密、query 或片段，收到 "${raw}"。\n\n${USAGE}`);
  }
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return url.href;
}

function parseListenerFlags(
  values: {
    readonly host?: string | undefined;
    readonly 'tls-cert'?: string | undefined;
    readonly 'tls-key'?: string | undefined;
  },
  hasUnixSocket: boolean,
): { readonly host?: string; readonly tls?: NonNullable<ServeInvocation['tls']> } {
  const host = values.host;
  const certFile = values['tls-cert'];
  const keyFile = values['tls-key'];
  for (const [flag, value] of [
    ['--tls-cert', certFile],
    ['--tls-key', keyFile],
  ] as const) {
    if (value !== undefined && value.trim() === '') {
      throw new Error(`${flag} 要給一個檔案路徑。\n\n${USAGE}`);
    }
  }
  if ((certFile === undefined) !== (keyFile === undefined)) {
    throw new Error(`--tls-cert 與 --tls-key 要一起給：只給一個不是一組憑證。\n\n${USAGE}`);
  }
  if (hasUnixSocket && (host !== undefined || certFile !== undefined)) {
    throw new Error(
      `--host、--tls-cert、--tls-key 不能配 --unix-socket：那條路徑只讓同主機的反向代理連進來，TLS 歸代理。\n\n${USAGE}`,
    );
  }
  const tls = certFile !== undefined && keyFile !== undefined ? { certFile, keyFile } : undefined;
  if (host === undefined) return tls === undefined ? {} : { tls };
  const kind = classifyBindHost(host);
  if (kind === undefined) {
    throw new Error(
      `--host 要給一個具體的 IPv4 或 IPv6 位址（不收主機名，也不收帶 %zone 的寫法），收到 ${JSON.stringify(host)}。\n\n${USAGE}`,
    );
  }
  if (kind === 'wildcard') {
    throw new Error(
      `--host ${host} 是 wildcard 位址：綁每一張網卡等於把 agent 的遠端執行開給整個網路，請改綁一個具體的位址。\n\n${USAGE}`,
    );
  }
  if (kind === 'network' && tls === undefined) {
    throw new Error(
      `--host ${host} 不是 loopback 位址，要配 --tls-cert 與 --tls-key：多人共用的內網上走明文，登入的 token 與會話 cookie 就送上網路。經反向代理終止 TLS 的部署不用 --host，照舊綁 loopback 或聽 socket。\n\n${USAGE}`,
    );
  }
  return tls === undefined ? { host } : { host, tls };
}

/**
 * `--unix-socket` 與 `--socket-group`：兩個一起給或都不給，不能配明著給的 `--port`，要配 `--public-url`。
 *
 * @throws 少了另一半、`--unix-socket` 給了空字串、撞到明著給的 `--port`、沒有 `--public-url`，或 gid 不是非負整數；訊息接著印用法。
 */
function parseUnixSocket(
  values: {
    readonly 'unix-socket'?: string | undefined;
    readonly 'socket-group'?: string | undefined;
    readonly port?: string | undefined;
  },
  publicUrl: string | undefined,
): ServeInvocation['unixSocket'] {
  const path = values['unix-socket'];
  const group = values['socket-group'];
  if (path === undefined && group === undefined) return undefined;
  if (path !== undefined && path.trim() === '') {
    throw new Error(`--unix-socket 要給 socket 的路徑。\n\n${USAGE}`);
  }
  if (path === undefined) {
    throw new Error(`--socket-group 要配 --unix-socket <path>。\n\n${USAGE}`);
  }
  if (group === undefined) {
    throw new Error(
      `--unix-socket 要配 --socket-group <gid>：socket 目錄的群組要是代理的那一個。\n\n${USAGE}`,
    );
  }
  if (values.port !== undefined) {
    throw new Error(`--unix-socket 不能配 --port：一次只聽一個地方。\n\n${USAGE}`);
  }
  if (publicUrl === undefined) {
    throw new Error(
      `--unix-socket 要配 --public-url：socket 沒有瀏覽器開得到的網址，網址要印代理對外的那一個。\n\n${USAGE}`,
    );
  }
  try {
    return { path, group: parseSocketGroup(group) };
  } catch (error) {
    throw new Error(`${errorMessage(error)}\n\n${USAGE}`);
  }
}

/**
 * 每輪標籤的管理路由過信任圍欄（`request-trust.ts` 的 `isTrustedWireRequest`）要的三格：綁了 `--host` 才帶綁定位址，
 * 帶了 TLS 才是 `https:`。
 */
export function wireTrustOptions(
  invocation: Pick<ServeInvocation, 'trustedHosts' | 'host' | 'tls'>,
): {
  readonly trustedHosts: readonly string[];
  readonly bindHost?: string;
  readonly scheme?: 'https:';
} {
  return {
    trustedHosts: invocation.trustedHosts,
    ...(invocation.host !== undefined && { bindHost: invocation.host }),
    ...(invocation.tls !== undefined && { scheme: 'https:' as const }),
  };
}

export function parseServeArgs(argv: readonly string[]): ServeInvocation {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        live: { type: 'boolean', default: false },
        patch: { type: 'string', multiple: true },
        workspace: { type: 'string' },
        sandbox: { type: 'string' },
        'session-log': { type: 'string' },
        'agent-loop': { type: 'string' },
        port: { type: 'string' },
        host: { type: 'string' },
        'tls-cert': { type: 'string' },
        'tls-key': { type: 'string' },
        'trusted-host': { type: 'string', multiple: true },
        'public-url': { type: 'string' },
        'unix-socket': { type: 'string' },
        'socket-group': { type: 'string' },
        compression: { type: 'string' },
        'compression-level': { type: 'string' },
        'compression-threshold': { type: 'string' },
        'goal-driver': { type: 'boolean', default: false },
        'no-goal-driver': { type: 'boolean', default: false },
        'dump-config': { type: 'boolean', default: false },
        'dump-config-schema': { type: 'boolean', default: false },
        'dump-default-config': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
        version: { type: 'boolean', default: false },
        'process-model': { type: 'string' },
      },
    });
  } catch (error) {
    throw new Error(`${errorMessage(error)}\n\n${USAGE}`);
  }

  const { values } = parsed;
  if (values.workspace !== undefined && values.workspace.trim() === '') {
    throw new Error(`--workspace 要給一個目錄路徑。\n\n${USAGE}`);
  }
  const patches = values.patch;
  if (patches !== undefined) {
    if (patches.some((patch) => patch.trim() === '')) {
      throw new Error(`--patch 要給一個檔案路徑。\n\n${USAGE}`);
    }
  }
  if (values['session-log'] !== undefined && values['session-log'].trim() === '') {
    throw new Error(`--session-log 要給一個目錄路徑。\n\n${USAGE}`);
  }

  const sandbox = parseSandboxMode(values.sandbox, values.workspace, USAGE);
  const agentLoop = parseAgentLoop(values['agent-loop'], USAGE);

  if (values['goal-driver'] === true && values['no-goal-driver'] === true) {
    throw new Error(
      `--goal-driver 與 --no-goal-driver 不能一起給：一個要開、一個要關。\n\n${USAGE}`,
    );
  }

  const dumpConfig = values['dump-config'] === true;
  const dumpConfigSchema = values['dump-config-schema'] === true;
  if (dumpConfigSchema && dumpConfig) {
    throw new Error(`--dump-config-schema 不能配 --dump-config：一次只印一種。\n\n${USAGE}`);
  }

  // 見 `cli.ts` 的同一段：三種印法互斥，只印出貨那一層時 `--patch` 沒有意思。
  const dumpDefaultConfig = values['dump-default-config'] === true;
  if (dumpDefaultConfig) {
    if (dumpConfig) {
      throw new Error(`--dump-default-config 不能配 --dump-config：一次只印一種。\n\n${USAGE}`);
    }
    if (dumpConfigSchema) {
      throw new Error(
        `--dump-default-config 不能配 --dump-config-schema：一次只印一種。\n\n${USAGE}`,
      );
    }
    if (patches !== undefined) {
      throw new Error(
        `--dump-default-config 不能配 --patch：它只印出貨那一層，不讀任何覆寫檔。\n\n${USAGE}`,
      );
    }
  }

  const processModel = values['process-model'];
  if (processModel !== undefined && !(PROCESS_MODELS as readonly string[]).includes(processModel)) {
    throw new Error(`--process-model 只收 per-thread，收到 "${processModel}"。\n\n${USAGE}`);
  }

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port 要給 0 到 65535 之間的整數，收到 "${values.port}"。\n\n${USAGE}`);
  }

  const trustedHosts = values['trusted-host'] ?? [];
  for (const entry of trustedHosts) {
    try {
      assertTrustedAuthority(entry);
    } catch (error) {
      throw new Error(`${errorMessage(error)}\n\n${USAGE}`);
    }
  }
  const publicUrl =
    values['public-url'] === undefined ? undefined : parsePublicUrl(values['public-url']);
  const unixSocket = parseUnixSocket(values, publicUrl);
  const { host, tls } = parseListenerFlags(values, unixSocket !== undefined);

  // 壓縮旗標的驗證：不合法是 usage error，在任何檔案寫入之前失敗。
  let compression: WireCompression | undefined;
  try {
    compression = parseCompressionFlags({
      compression: values.compression,
      level: values['compression-level'],
      threshold: values['compression-threshold'],
    });
  } catch (error) {
    throw new Error(`${errorMessage(error)}\n\n${USAGE}`);
  }

  return {
    live: values.live === true,
    port,
    ...(host !== undefined && { host }),
    ...(tls !== undefined && { tls }),
    trustedHosts,
    ...(unixSocket !== undefined && { unixSocket }),
    ...(publicUrl !== undefined && { publicUrl }),
    ...(compression !== undefined && { compression }),
    ...(patches !== undefined && { patches }),
    ...(values.workspace !== undefined && { workspace: values.workspace }),
    ...(sandbox !== undefined && { sandbox }),
    ...(values['session-log'] !== undefined && { sessionLog: values['session-log'] }),
    ...(agentLoop !== undefined && { agentLoop }),
    // **serve 預設開，CLI 預設關**：要核准的工具在 serve 上是停下來等人，CLI 的
    // `HEADLESS_APPROVALS` 則確定性拒絕、續行只會一再撞同一個拒絕空轉。`--goal-driver` 留著
    // 當成「明講要開」，與 CLI 共用同一個旗標名；`--no-goal-driver` 關掉。
    goalDriver: values['no-goal-driver'] !== true,
    dumpConfig,
    dumpConfigSchema,
    dumpDefaultConfig,
    help: values.help === true,
    version: values.version === true,
    ...(processModel !== undefined && { processModel: processModel as ProcessModel }),
  };
}

export interface RunServeOptions {
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly log?: (line: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * 網頁 `dist` 的目錄，只給測試用。產品路徑不設：
   * 位置由前端套件的 manifest 反查，不是設定。
   */
  readonly webDist?: string;
  /**
   * home 鎖拿鎖的那一下，只給測試用：測試的鎖是系統 perl，「這個平台拿不到」與 `EACCES` 兩條路走不到，
   * 不換就是沒驗過就出貨。產品路徑不設，走 spawner（`kernel-file-lock.ts`）。
   */
  readonly homeLock?: TryLock;
  /**
   * 記憶體量具讀外界的縫，只給測試用：用量警告要「70% → 80% → 69%」這樣的讀數序列，不靠真的把記憶體吃到 75%。
   * 產品路徑不設，量具讀真的 `/proc`、`/sys/fs/cgroup` 與 `process`。
   */
  readonly memoryGaugeDeps?: MemoryGaugeDeps;
  /**
   * 「thread → 可寫根」（{@link WorkspaceRootOf}），只給測試用：A 回 X、B 回 Y，才量得出每一格都跟著 thread 走而不是行程級的同一個根。
   * 產品路徑不設，用 `thread-roots.ts` 的 `createThreadPlacer`（新 thread 配私有根，`--workspace` 唯讀共用）。給了這一支就換成
   * `createFixedThreadPlacer`：沒有私有根、沒有 `/shared`，續接守衛逐字比。**有沒有圍堵仍由 `--workspace` 決定**（行程級），這一支只回根的值。
   */
  readonly workspaceRootOf?: WorkspaceRootOf;
  /**
   * 會話日誌的位元組額度，只給測試用：換一本小的，才量得出「太大的拒收、小的照常」而不必造幾百 MiB 的日誌。
   * 產品路徑不設，照 `thread-capacity` 的 `sessionLogBudgetMiB` 開一本（不寫就自動算）。serve 自己的存放處與引用候選逐格開的都記在這一本。
   */
  readonly sessionLogBudget?: SessionLogBudget;
  /**
   * 起成對話行程（`conversation-process.ts` 用）；省略就是一般的 serve（聽 port 或 `--unix-socket`、帶登入）。
   * 見 {@link ConversationProcessMode}。
   */
  readonly conversation?: ConversationProcessMode;
  /**
   * 起成 per-thread 的前台（`front-process.ts` 用）：登入、網頁、營運端點跟 single 一樣，
   * 指名一條 thread 的 wire 請求轉給那條的對話行程（`front-wire.ts`）。跟 {@link conversation} 只能給一個，兩個都給就拋。
   */
  readonly front?: FrontProcessMode;
  /**
   * macOS 原生的開發路徑（`process-launcher.ts` 的 `composition`）：一般的 serve，但根是葉子的根，`contract: 'v2'` 的列經橋送進內核，
   * 這個行程自己當唯一的葉子（`serve-composition.ts` 起一對加宿主，起好之後 serve 才開始聽）。跟 {@link conversation}、{@link front} 只能給一個。
   */
  readonly composition?: ServeCompositionMode;
}

/** macOS 開發路徑交給組裝的兩個出口（`cli-composition.ts` 的 `createCliPairLinks`），橋接上之前的呼叫會等。 */
export interface ServeCompositionMode {
  /** 宿主服務的門面：`mcp/client` 經橋叫組合行程代發，其餘一律 `host_absent`。 */
  readonly hostBridge: HostBridge;
  /** 會話日誌的寫入交給組合行程；省略就由這個行程自己寫。 */
  readonly sessionLog?: SessionLogLink;
  /**
   * 開始聽之前叫一次並等它：起一對、把橋接到 `tree` 上。回來之後才建 listener、印網址；它拋錯就是啟動失敗。
   * 排在任何可能組對話的起動步驟之前（補標的收件匣）。
   */
  readonly beforeListen: (serve: {
    readonly tree: LeafTree;
    readonly warn: (line: string) => void;
  }) => Promise<void>;
}

/** per-thread 前台要的：監督行程的控制面、往對話行程的轉送器、從對話行程接進來的全域下行、對話行程回報的 plugin 綁定。 */
export interface FrontProcessMode {
  readonly supervisor: SupervisorClient;
  readonly forwarder: FrontForwarder;
  readonly downlinks: FrontDownlinks;
  readonly feed: FrontFeed;
  readonly plugins: FrontPluginBindings;
  /** 對話行程推來的回合失敗（`/metrics` 的 `nexus_turn_failures_total`）；指標關著就不接。 */
  readonly turnFailures: FrontTurnFailures;
  /** 對話行程推來的「掛不上的列」與「插件自己停用」，前台代記進變更紀錄（`front-plugin-failures.ts`）；無條件開。 */
  readonly pluginFailures: FrontPluginFailures;
  /** 組合行程有會話日誌根，前台要送核准回條（`process-launcher.ts` 的 `takeFrontArgv`）。 */
  readonly recordApprovals: boolean;
}

/**
 * 對話行程：同一套組裝，
 * 但一個行程只放一條 thread，前台經 Unix socket 轉送。跟 serve 不同的只有這幾處：
 *
 * - 不拿 home 鎖：同一個 home 底下有前台與許多對話行程。整台只做一次的事（清工具結果暫存、寫 `plugin-snapshot.json`）也不做，歸前台。
 * - 聽 {@link socketPath}，不綁 port；只接 wire，沒有網頁、探針、指標，也不接 WebSocket 升級（前台把它轉成一般請求）。
 * - 不起內容搜尋（跨 thread，歸前台）。不印網址。
 * - handler 只認 {@link boundThread} 那一條、不自己逐出（什麼時候收由監督行程決定），一輪的邊緣交給 {@link onTurn}。
 *
 * 登入只在前台：對話行程不建 `LoginSessions`、不讀瀏覽器會話密鑰，驗證用 {@link auth}，信任來自 socket 所在目錄的權限。
 */
export interface ConversationProcessMode {
  readonly socketPath: string;
  /** socket 上的驗證：`peer-socket-auth.ts` 的 `openPeerSocketAuth` 驗過 {@link socketPath} 所在目錄之後交的那一支。 */
  readonly auth: WireAuth;
  readonly boundThread: () => string | undefined;
  readonly onTurn: (threadId: string, phase: 'begin' | 'end') => void;
  /** 宿主服務的門面（`@nexus/host-bridge`），每條 thread 的組裝都交同一個。省略＝沒有宿主，組裝點交一律回 `host_absent` 的那一個。 */
  readonly hostBridge?: HostBridge;
  /** 組合模式（`--kernel`）：清單上 `contract: 'v2'` 的列不交給 Loader，改經橋送進內核，樹上改由葉子薄層（`kernel-leaf.ts`）回報。 */
  readonly kernel?: true;
  /** 組合模式：會話日誌的寫入經這裡交給組合行程（{@link createCompositionSessionStore}）。 */
  readonly sessionLog?: SessionLogLink;
  /** 組合模式：會話日誌的寫入把手登記在這裡，給 MCP 出口找。 */
  readonly logHandles?: SessionLogHandles;
  /** 組合模式：核准的判斷經這裡問組合行程。只有 `--agent-loop native` 會叫它，最多一次；沒叫就不建這條連線。 */
  readonly approval?: () => SessionLogLink;
  /**
   * 模型請求並行閘：per-thread 下計數在監督行程（`supervisor-request-gate.ts`），上限也照監督行程給的，不照這個行程的 `live-model`。
   * 起動期叫一次，`warn` 是排隊逾時那一行的去處。省略就照 single 用行程內的那一份。
   */
  readonly requestGate?: (warn: (line: string) => void) => ModelRequestGate;
}

/**
 * serve 是哪一種：前台帶登入、網頁與營運端點，聽 port 或 `--unix-socket`（`ServeInvocation.unixSocket`）；
 * 對話行程只有 wire，聽監督行程給的 socket。
 */
type ServeListening =
  | {
      readonly kind: 'front';
      readonly accounts: { readonly store: AccountStore; readonly sessions: LoginSessions };
    }
  | { readonly kind: 'conversation'; readonly mode: ConversationProcessMode };

export interface RunningServe {
  readonly url: string;
  /** 每題一列的統計表（對話行程沒有）。開始聽之後就在背景整理。 */
  readonly turnStats?: TurnStats;
  /** 這一台用的 harness home（帳號簿、密鑰都在底下）。 */
  readonly home: string;
  /**
   * 收尾。`drain: false` 跳過 `/readyz` 的時間窗：致命例外的收尾只有 fail-loud 那 2 秒（`fail-loud.ts`），
   * 時間窗最多也是 2 秒，兩個加起來 dispose 會被 `exit(1)` 切掉（切掉的是 thread 收尾與落盤）；
   * 而且那一段時間 serve 還在收新回合，跟「不讓壞掉的 serve 存活」衝突。預設（省略）等時間窗，SIGTERM／SIGINT 走這條。
   */
  close(options?: { readonly drain?: boolean }): Promise<void>;
  /** 停收新的請求、不關 listener：`close` 的第一步單獨拿出來（`/readyz` 回 503，會開新一輪的命令回 `server_closing`）。叫幾次都一樣。 */
  stopAdmission(): void;
  /**
   * `close` 的前段單獨拿出來：停准入、等收尾時間窗、關 listener 與下行。
   * 叫幾次都一樣，之後的 `close` 不重做這一段，失敗由 `close` 拋。
   */
  closeListener(): Promise<void>;
  /** 伺服器日誌 `serve` logger 的 `warn`。行程層的收尾逾時那一行從這裡寫（{@link installServeProcessLifecycle}）。 */
  readonly warn: (line: string) => void;
  /**
   * 影子比對的計數：一台 server 一份，每條 thread 的組裝傳同一份。
   * 不是 `match` 的那幾次另走伺服器日誌的 `history-shadow` logger（debug 等級）。
   */
  readonly historyShadow: HistoryShadowTally;
  /** 對話行程模式（{@link RunServeOptions.conversation}）才有：控制面要問的那支 handler。 */
  readonly conversationHandler?: ControlledHandler;
  /** 對話行程模式帶了 {@link ConversationProcessMode.kernel} 才有：葉子薄層把那幾列掛進去的那棵樹。 */
  readonly kernelTree?: LeafTree;
}

/**
 * 網頁 `dist` 的位置：
 * 從前端套件的 manifest 反查，不做成設定。**存不存在是請求當下的事**（`web-static.ts`）。
 */
function resolveWebDist(): string {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve('@nexus/web/package.json')), 'dist');
}

/** 瀏覽器的身分只有帳號登入與嵌入 cookie 兩種；沒有不經帳號就換得到的那一種。 */
function frontAuth(accounts: LoginSessions, embed: EmbedSessionCookies | undefined): WireAuth {
  return {
    authenticate: (headers) => accounts.authenticate(headers) ?? embed?.authenticate(headers),
  };
}

/**
 * 按路徑把請求分給三個面。
 *
 * `/livez`、`/readyz`、`/metrics` 給探針與指標（先過信任圍欄，見 `ops-endpoints.ts`）——**排在 `/threads` 的判斷之前**；
 * `/threads` 與它底下的路徑給 wire——圍欄、會話 cookie、JSON 閘門都在那裡；其他給網頁的靜態服務。
 * 瀏覽器的導覽請求（`GET /`）因此碰不到 wire 的 JSON 閘門（導覽不帶 `content-type`）：
 * index 走 `web-static.ts` 的登入檢查，API 走 wire 的 JSON 閘門。
 */
function routeBySurface(
  wire: WireHandler,
  web: (request: Request) => Promise<Response>,
  ops: OpsEndpoints,
  embed?: { readonly login: EmbedLogin; readonly session: EmbedSession },
  accounts?: AccountRoutes,
  turnLabels?: TurnLabelRoutes,
  mcpAdmin?: McpAdminRoutes,
  conversationSearch?: ConversationSearchRoutes,
  labelBackfill?: LabelBackfillRoutes,
): WireHandler {
  return {
    handle: (request) => {
      const { pathname } = new URL(request.url);
      if (isOpsPath(pathname)) return ops.handle(request);
      if (accounts !== undefined && isAccountAuthPath(pathname)) return accounts.handle(request);
      if (turnLabels !== undefined && isTurnLabelPath(pathname)) return turnLabels.handle(request);
      if (mcpAdmin !== undefined && isMcpAdminPath(pathname)) return mcpAdmin.handle(request);
      if (conversationSearch !== undefined && isConversationSearchPath(pathname))
        return conversationSearch.handle(request);
      if (labelBackfill !== undefined && isLabelBackfillPath(pathname))
        return labelBackfill.handle(request);
      if (embed !== undefined && pathname === EMBED_EXCHANGE_PATH)
        return embed.login.handle(request);
      if (embed !== undefined && pathname === EMBED_SESSION_PATH)
        return embed.session.handle(request);
      return isThreadsPath(pathname) || isThreadsPath(withoutEmbedPrefix(pathname) ?? '')
        ? wire.handle(request)
        : web(request);
    },
    close: () => wire.close(),
  };
}

/**
 * 這條 thread 以前在這個會話根寫過的話接回來；沒寫過回 `undefined`，由呼叫端開新的。
 *
 * **只有「找不到」准退到新開**（{@link SessionNotFoundError}）。壞檔（壞行之後還有收尾事件的那種；
 * 尾端沒收尾的壞行是當機的尾巴，續接時丟掉、不算壞檔）、版本太新、別的行程
 * 握著都照拋：退到新開的話 `create` 會撞上已存的檔、當下就拋，thread 建不起來，而拋的是「已經存在」不是真正的原因。
 *
 * @param store - 這個專案的會話根。
 * @param threadId - 就是 root 會話的 id。
 * @returns 讀回來的那份，或沒寫過時的 `undefined`。
 */
async function resumeThread(
  store: SessionStore,
  threadId: string,
): Promise<ResumedStoredSession | undefined> {
  try {
    // 當掉那一輪的收尾在這裡寫回檔上；交回的 events 已含補結，`storedCount` 跟著算進去。
    return await resumeClosingInterruptedTurn(store, threadId);
  } catch (error: unknown) {
    if (error instanceof SessionNotFoundError) return undefined;
    throw error;
  }
}

/**
 * @returns 它的位址與收掉它的方法；`--help` 時回 undefined（只印用法）。
 */
export async function runServe(options: RunServeOptions): Promise<RunningServe | undefined> {
  if (
    [options.front, options.conversation, options.composition].filter((mode) => mode !== undefined)
      .length > 1
  ) {
    throw new Error('runServe：front、conversation 與 composition 只能給一個');
  }
  const log = options.log ?? ((line: string) => console.log(line));
  const invocation = parseServeArgs(options.argv);
  if (invocation.help) {
    log(USAGE);
    return undefined;
  }
  if (invocation.version) {
    log(HARNESS_VERSION);
    return undefined;
  }

  await assertPatchesOutsideWorkspace({
    workspace: invocation.workspace,
    cwd: options.cwd ?? process.cwd(),
    patches: invocation.patches,
  });

  // **在開 server 之前印完就走**，同 `cli.ts`：印設定不需要開始聽，也不該因為 port 或 socket 被佔住
  // 就看不到設定。
  if (invocation.dumpConfigSchema) {
    // 同 `cli.ts`：標準輸出只放那份 JSON，診斷走標準錯誤；不完整時文件印完之後拋 `ConfigSchemaIncompleteError`。
    await runDumpConfigSchema(
      () =>
        composeDefaultEntries({
          serve: true,
          env: options.env ?? process.env,
          ...(invocation.patches !== undefined && { patches: invocation.patches }),
        }),
      {
        out: (text) => {
          log(text.trimEnd());
        },
        err: (text) => {
          process.stderr.write(`${text.trimEnd()}\n`);
        },
      },
    );
    return undefined;
  }
  // 只印出貨那一層：同 `cli.ts`，不讀 home 覆寫檔，所以覆寫檔壞了也印得出來。
  if (invocation.dumpDefaultConfig) {
    log(renderShippedConfigDump({ serve: true }).trimEnd());
    return undefined;
  }
  if (invocation.dumpConfig) {
    log(
      renderLayeredConfigDump({
        serve: true,
        env: options.env ?? process.env,
        ...(invocation.patches !== undefined && { patches: invocation.patches }),
      }).trimEnd(),
    );
    return undefined;
  }

  // socket 目錄的權限排在 home 鎖之前驗：不合就起不來，一個檔都沒寫。
  if (invocation.unixSocket !== undefined) {
    if (options.conversation !== undefined) {
      throw new Error('對話行程不收 --unix-socket：它的 socket 由監督行程給（--socket）');
    }
    await assertProxySocketDirectory(invocation.unixSocket.path, invocation.unixSocket.group);
  }

  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  // **key 來源與 home 不能跟 `--workspace` 重疊**：排在 home 鎖之前——拿鎖會先 `mkdir` home，排在後面的話被拒的
  // 那一次已經在工作區裡建出 `home/serve.lock`；也排在讀 `.env` 之前，工作區裡那一份不先載入就拒絕。印設定那幾個分支不寫 home，不受影響。
  await assertLaunchPathsOutsideWorkspace({ workspace: invocation.workspace, cwd, env });
  // **同一個 home 只能起一個 serve**：排在印設定那幾個分支之後（它們不寫 home），其餘一切之前——
  // 讀 `.env`、裝代理、確保變更紀錄在、清暫存、寫快照、建密鑰、讀釘選檔，這些都碰 home。第二台在這裡就被拒，
  // 一個檔都沒寫。起不來的每一條路都放鎖，正常 `close()` 在最後一步放（下面）。
  // 平台拿不到 flock 時照常起來、講一聲（同會話寫租約）；`EACCES` 這類其餘的錯原樣往外拋。
  // 對話行程不拿：同一個 home 底下有前台與許多對話行程，整台只做一次的事歸前台。
  const homeLock =
    options.conversation === undefined
      ? await acquireHomeLock(resolveHarnessHome(env), options.homeLock)
      : { unavailable: '對話行程不拿 home 鎖' };
  const releaseHomeLock = async (): Promise<void> => {
    if ('unavailable' in homeLock) return;
    try {
      await homeLock.release();
    } catch (error: unknown) {
      log(`[home 鎖] 放鎖失敗：${errorChain(error)}`);
      throw error;
    }
  };
  // **根由這裡持有**。Cordis 根的 logger 是伺服器日誌的出口，所以 `attachLog` **在第一行日誌之前**呼叫：
  // exporter 要讀完清單才知道設定，晚掛上時先回放緩衝，所以排在它前面的幾行（home 鎖、代理）一樣印得出來；
  // 起不來的路徑掛出廠設定（`mountDefault`）。
  // 預設答題管道由入口給：serve 有人在（web 收得到問題），組裝時也不傳 `approvals`——同一個決定。
  // 「有沒有圍堵」也由入口給：跟每條 thread 組裝時算的是同一支 `resolveWorkspaceRoot`、同一個 cwd，整台一份。可寫根不在這裡：逐條 thread。
  let root: AssemblyRoot | undefined;
  let serverLog: ServerLog | undefined;
  let started: RunningServe;
  try {
    // 行程級只留「有沒有圍堵」：可寫根是逐條 thread 的，每條 thread 組裝時才依 thread 取。
    const contained = resolveWorkspaceRoot(invocation.workspace, cwd) !== undefined;
    const rootOptions = {
      channel: entryApprovalChannel(undefined),
      ...(contained && { contained }),
    };
    root =
      options.conversation?.kernel === true || options.composition !== undefined
        ? createLeafRoot({ ...rootOptions, bridgeLater: true })
        : (await import('./cordis-root.js')).createCordisRoot(rootOptions);
    serverLog = createServerLog(log);
    await root.attachLog(serverLog);
    if ('unavailable' in homeLock && options.conversation === undefined) {
      serverLog.serve.warn(
        `[home 鎖] 這個平台拿不到 home 鎖，不擋第二個 serve：${homeLock.unavailable}`,
      );
    }
    started = await startUnderHomeLock(options, invocation, env, cwd, serverLog, root);
  } catch (error) {
    // 根在這裡收掉（`dispose` 冪等，`startUnderHomeLock` 自己收過也沒關係）；收之前先掛 exporter，收尾拋的錯才印得出來。
    serverLog?.mountDefault();
    await root?.dispose().catch(() => {});
    await releaseHomeLock().catch(() => undefined);
    throw error;
  }
  return {
    ...started,
    close: async (options) => {
      // 放鎖是 `close()` 的最後一步，排在 server、thread、日誌、根、代理都收完之後：鎖放掉之後，
      // 下一台才可以碰這些檔。收尾失敗也要放；兩邊都失敗時以收尾的為主。
      let closeFailure: { readonly error: unknown } | undefined;
      try {
        await started.close(options);
      } catch (error: unknown) {
        closeFailure = { error };
      }
      try {
        await releaseHomeLock();
      } catch (error: unknown) {
        closeFailure ??= { error };
      }
      if (closeFailure !== undefined) throw closeFailure.error;
    },
  };
}

/** {@link runServe} 在 home 鎖就位之後的其餘部分：啟動環境、代理、載清單、組裝、開始聽。 */
async function startUnderHomeLock(
  options: RunServeOptions,
  invocation: ServeInvocation,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  serverLog: ServerLog,
  root: AssemblyRoot,
): Promise<RunningServe> {
  // **真模型路徑的啟動環境：兩層 `.env`**，排在讀清單與建密鑰之前：壞的 `.env` 與舊位置搬家訊息在
  // server 還沒起來的時候就講。沒帶 `--live` 不讀任何 `.env`。
  const liveLaunch = invocation.live ? loadLiveLaunchEnv({ cwd, env, store: true }) : undefined;
  // **對外代理：啟動流程的第一件事**，排在載完環境之後、第一顆外掛載入之前。假模型路徑沒有 `.env`，
  // 用只有行程環境的那一層。server 起不來就當場還原；起來了，收尾跟著 `close()` 走。
  const disposeProxy = await installLaunchProxy(
    liveLaunch?.launchEnv ?? processLaunchEnv(),
    (message) => {
      serverLog.serve.warn(message);
    },
  );
  // **MCP 連線池整台一份**：試組與每條 thread 都從它取，一份設定一份連線。起不來與關掉時都在這裡收，排在 server 自己的
  // 收尾（thread 都撤了）之後、卸載根之前（池最後那句「關閉確認不到」要印得出來）。
  const mcpPool = new McpConnectionPool({
    log: (message) => {
      serverLog.logger('mcp').warn(message);
    },
    error: (message) => {
      serverLog.logger('mcp').error(message);
    },
  });
  // **根（上面 `runServe` 建的）起不來與關掉時都在這裡卸載**，排在 server 自己的收尾之後、還原代理之前。
  let running: RunningServe;
  let failureRecorder: FailureRecorder | undefined;
  try {
    const pluginFailureOutbox =
      options.conversation === undefined
        ? undefined
        : new PluginFailureOutbox({
            warn: (line) => {
              serverLog.serve.warn(line);
            },
          });
    failureRecorder =
      pluginFailureOutbox ??
      createFailureRecorder({
        path: join(resolveHarnessHome(env), PLUGIN_JOURNAL_FILE_NAME),
        effective: hostActor(env).effective,
        log: (line) => {
          serverLog.serve.info(line);
        },
        warn: (line) => {
          serverLog.serve.warn(line);
        },
      });
    running = await startServer(
      options,
      invocation,
      liveLaunch,
      serverLog,
      root,
      mcpPool,
      failureRecorder,
      pluginFailureOutbox,
    );
  } catch (error) {
    serverLog.mountDefault();
    await failureRecorder?.flush();
    await mcpPool.close();
    await root.dispose().catch(() => {});
    await disposeProxy();
    throw error;
  }
  return {
    ...running,
    close: async (options) => {
      try {
        try {
          try {
            await running.close(options);
          } finally {
            await mcpPool.close();
          }
        } finally {
          await root.dispose();
        }
      } finally {
        await disposeProxy();
      }
    },
  };
}

/** {@link runServe} 在啟動環境與代理都就位之後的其餘部分：載清單、組裝、開始聽。 */
async function startServer(
  options: RunServeOptions,
  invocation: ServeInvocation,
  liveLaunch: LiveLaunch | undefined,
  serverLogOut: ServerLog,
  root: AssemblyRoot,
  mcpPool: McpConnectionPool,
  failureRecorder: FailureRecorder,
  pluginFailureOutbox: PluginFailureOutbox | undefined,
): Promise<RunningServe> {
  // 這裡已經握著 home 鎖：這個時間以前的暫存都來自已經結束的行程。
  const serveStartedAtMs = Date.now();
  // `goalDriver` 那個閉包的參數也叫 `log`（它是讀日誌的 getter），所以伺服器日誌的三支在這裡另取名字，不讓兩個 `log` 在同一段裡打架。
  // **每一行伺服器日誌都帶等級**：`log` 是狀態披露（info），`warn` 是要人處理的，`fail` 是起不來與收不了的（error）。
  // 傳給別的函式當 `log`／`warn` 回呼時，照那個回呼講的是哪一種接哪一支。
  const log = (line: string): void => {
    serverLogOut.serve.info(line);
  };
  const warn = (line: string): void => {
    serverLogOut.serve.warn(line);
  };
  const fail = (line: string): void => {
    serverLogOut.serve.error(line);
  };
  const cwd = options.cwd ?? process.cwd();
  // **瀏覽器會話的密鑰也從這一份 env 解 home**：日誌根與密鑰落在同一個 home 底下。
  // 密鑰在下面讀：權限過寬、記錄壞掉，都該在 server 還沒起來的時候就講。每次啟動只讀這一次，
  // 之後在記憶體裡驗。
  const env = options.env ?? process.env;
  // **沒帶 `--live` 也建一份憑證服務**：MCP 設定裡的憑證引用跟模型 key 同一條規則（受管檔 > 啟動環境），只是沒有 `.env`
  // 那兩層。受管檔不在這裡檢查，引用它的列連線時才讀：從沒讀成功過就壞了，只讓引用它的那幾列連不上；讀成功過之後再壞，照憑證服務的
  // 規則續用上一份並警告。
  const credentials =
    liveLaunch?.credentials ??
    createCredentialService({
      home: resolveHarnessHome(env),
      launchEnv: processLaunchEnv(),
      store: true,
    });
  credentials.onRejected(warn);
  // **清單只有一個來源：出貨的 `cordis.yml` 加上使用者那兩層**，與 CLI 同一條
  // 路：同一個函式、同一個 home 層、同一組 `--patch`。
  //
  // **它排在瀏覽器會話之前，那是承重的**：
  // cookie 的有效期由清單上 `#settings/browser-session` 那一列講，密鑰讀出來的那一刻就要有它。
  // **serve 多疊一層專屬的出貨清單**（`cordis.serve.yml`）：每一輪改了哪些檔那一列只在這裡。
  //
  // **清單的第二層是變更紀錄**：讀清單之前先確保紀錄在。建檔那一步在鎖裡做，serve 與 CLI 同時第一次啟動只會建一次
  // （`plugin-config.ts` 的 `prepareJournal`）；對話行程不建，由前台建。
  if (options.conversation === undefined) await prepareJournal({ env });
  // **插件自己停用了自己也記一筆**：Loader 自我停用那一格的呼叫點發的事件，由樹轉進來；只記不折，閃動由樹的記憶止住。
  root.tree.onSelfDisable = (event) => failureRecorder.noteSelfDisabled(event);
  // 對話行程交給前台講（每條對話各有一個行程）；整台只有這個行程的（macOS 原生 `serve`）自己講。
  root.tree.onKernelCut = (event) => {
    if (pluginFailureOutbox === undefined) warn(`[清單] ${describeKernelCut(event)}`);
    else pluginFailureOutbox.noteCut(event);
  };
  const loadStartedAt = resultClock();
  const loaded = await loadDefaultPlugins(
    {
      serve: true,
      env,
      ...(invocation.patches !== undefined && { patches: invocation.patches }),
      ...(options.conversation !== undefined && { warn: () => {} }),
    },
    { tree: root.tree },
  );
  const loadEndedAt = resultClock();
  // **伺服器日誌的 exporter 在清單讀完的這一刻掛上**：設定來自 `#settings/logger-console` 那一列，掛上時先回放緩衝，
  // 排在它前面的幾行（home 鎖、代理）與下面「必掛的掉了」那一段的話都印得出來。
  const plugins: readonly PluginEntry[] = loaded.plugins;
  serverLogOut.mount(startupSetting(plugins, loggerConsolePlugin));
  // **掉了哪幾列在這裡判第一次**，同 CLI 那一刻：必掛的掉了就在這裡起不來——還沒建瀏覽器會話密鑰、還沒綁
  // port。可少掛的掉了先不印，等下面試組那一次補完再合成一段。掉了的列在清單上已標成沒掛，每條 thread 組裝時照樣跳過。
  const audit = { live: invocation.live };
  try {
    auditStartupEntries(loaded, { ...audit, serveStartup: true });
  } catch (error) {
    if (error instanceof StartupError) {
      // 啟動沒有「上一次」可比，不帶 newlyDropped（啟動試組不套新規則）。
      failureRecorder.note(failedRowsOf(error.dropped, undefined), 'startup');
    }
    throw error;
  }
  failureRecorder.note(failedRowsOf(loaded.dropped, undefined), 'startup');
  const optionalEntries = optionalEntriesOf(loaded, { ...audit, serveStartup: true });
  // **起動期解一次、往下傳一份**：這兩顆都有消費者跑在任何 agent 出生之前（冷讀清單、帳號簿），那時
  // 還沒有註冊表可以讀服務。標題那兩個數字也往下傳給寫標題的 pump，同一份值。理由與偏離登記見
  // `settings/startup.ts` 的檔頭。
  // `browser-session` 那一列已經沒有消費者（cookie 的有效期改由 `account-session` 管）；必掛的檢查照留，讀了不用。
  startupSetting(plugins, browserSessionPlugin);
  const accountPolicy = startupSetting(plugins, accountPolicyPlugin);
  const accountSession = startupSetting(plugins, accountSessionPlugin);
  const threadTitle = startupSetting(plugins, threadTitlePlugin);
  // 交付檔那三個上限。**它們是 server 的性質，不是一條 thread 的性質**——兩支交付方法
  // 住在 `createWireHandler` 的閉包裡，一個 server 一次，所以值在這裡解、往下傳一份。
  const deliverableLimits = startupSetting(plugins, deliverableFilesPlugin);
  // 落盤的批次窗口。**同樣是 server 的性質**：`sessionStore` 一台伺服器一份，而窗口
  // 講的是那一顆 store 的寫入節奏——下面每一條 thread 各自接上去的協調器都吃這同一個數字。
  const persistenceWindow = startupSetting(plugins, sessionPersistencePlugin);
  // **落盤掛不掛也由清單講**。關掉的話
  // 下面一個 store 都不建、日誌根也不解析，`--session-log` 跟它矛盾就當場拋——同 CLI 那一份檢查。
  const persistenceMounted = startupEntryMounted(plugins, sessionPersistencePlugin);
  assertPersistenceFlags(
    invocation,
    persistenceMounted,
    dropReasonsOf(loaded, sessionPersistencePlugin),
  );
  // **在開 server 之前解析**，同 `cli.ts` 那條的理由：一個指錯地方的日誌根該在什麼都還沒起來的
  // 時候就講。同一個函式，所以「日誌不能落在 `--workspace` 底下」那條檢查兩個入口共用一份，預設值
  // （harness home 底下的 `sessions`）也是同一份。
  const sessionLogDir = persistenceMounted ? resolveSessionLogDir(invocation, cwd, env) : undefined;
  // 工具結果 meta 與壓縮摘要放上線的上限（結果文字不截）。**同樣是 server 的性質**：兩個消費點（即時的
  // `ThreadPump`、重播的 `historyPage`）都住在 `createWireHandler` 的閉包底下，一個 server 一次。
  const toolTextLimits = startupSetting(plugins, toolTextPlugin);
  // 插件投影 frame 的合併視窗。同樣是 server 的性質：每條 thread 的 pump 吃同一個數字。
  const projectionFlush = startupSetting(plugins, projectionFlushPlugin);
  // 過大工具結果的暫存：根與保留天數是 server 的性質，解一次；啟動時清一次超過保留期的檔，
  // 別人改得動的根不清，失敗只記一筆不擋啟動。**清掃在背景跑**：
  // 歸根所有，server 不等它就開始服務；卸載根（`close()` 與起不來的那幾條路）時等它收斂。
  const stashConfig = startupSetting(plugins, toolResultStashPlugin);
  const stashRoot = resolveToolResultStashRoot(stashConfig, env);
  const shutdownOwner = await root.shutdownOwner();
  if (options.conversation === undefined) {
    launchToolResultStashSweep(shutdownOwner, stashRoot, stashConfig.cleanupPeriodDays, warn);
  }
  // 外溢層的預算：server 的性質，解一次；省略就是不掛。
  const spillPolicy = startupSetting(plugins, spillPolicyPlugin);
  // 背景續行子代理：server 的性質，解一次；`one-shot` 就不傳，回到基座的 `task`。
  const backgroundSubagents = startupSetting(plugins, backgroundSubagentsPlugin);
  // 真實供應商的五個連線值。**model 是一條 thread 一顆**（下面每次 `createCliAgent` 各建
  // 一顆），但設定是 server 的性質：解在這裡，設定寫壞的話在 server 起來之前就失敗，而不是等到
  // 第一條 thread；啟動時印的模型名也從這一份來。
  const liveModel = startupRowConfig(plugins, LIVE_MODEL_ID, liveModelConfigSchema);
  // 這一把 key 來自哪一層：只講名字與來源、不含值；名字是 `live-model` 那一列的 `apiKeyEnv`，所以讀完設定才印。
  // 排在拿到 home 鎖之後（`runServe` 先拿鎖才進 `startServer`）、任何模型建構與請求之前。
  // 舊位置搬家檢查也在這裡、用同一個名字：設定要的那把找不到、而舊位置的 `.env` 還在才失敗；在 `startServer` 裡拋，鎖與根照一般的起不來路徑收。
  liveLaunch?.assertKeyLocated(liveModel.apiKeyEnv);
  const keySource = liveLaunch?.keySourceOf(liveModel.apiKeyEnv);
  if (keySource !== undefined) log(keySource);
  // 全機的模型請求並行閘：起動期建一份，每條 thread 的組裝共用。single 沒設 `maxConcurrentRequests` 就沒有；per-thread 用監督行程那一份。
  const requestGate =
    options.conversation?.requestGate !== undefined
      ? options.conversation.requestGate(warn)
      : createRequestGate(liveModel, warn);
  // 子代理逐次選模型：server 的性質，解一次、對著型錄驗一次（起不來就在 server 起來之前）。
  // 每個新會話在 `createAgent` 裡各自取樣，續接的會話讀日誌那一份。
  const modelSelection = startupSetting(plugins, subagentModelSelectionPlugin);
  assertAllowedModelsInCatalog(modelSelection, liveModel.models);
  // LLM 標題那一列，理由同上：標題模型一條 thread 一顆，設定是 server 的性質。沒帶 `--live` 也解——
  // 寫壞的設定不因為這一次用不到就放過，同 `live-model` 那一列。
  const threadTitleLlm = startupSetting(plugins, threadTitleLlmPlugin);
  // 每輪標籤那一列（#3950），理由同上；home 給主題清單與全機名額。掛不掛照樣由 `startupEntryMounted` 判（出廠是關的）。
  const turnLabels = {
    home: resolveHarnessHome(env),
    config: startupSetting(plugins, turnLabelLlmPlugin),
  };
  // 會話內容搜尋那一列。**掛沒掛與設定分開問**，同 `thread-title-llm`：`disabled: true` 是沒掛（搜尋一律回
  // 失敗），`openAt: never` 是掛了不開（沒東西可搜時回空）。出廠是後者，見 `settings/thread-search.ts`。
  const threadSearchMounted = startupEntryMounted(plugins, threadSearchPlugin);
  const threadSearchConfig = startupSetting(plugins, threadSearchPlugin);
  // 統計的日期照哪個時區切：統計表與補標共用。這一列寫壞起不來、也關不掉，讀到的一定是清單上那一列。
  const { timeZone: statsTimeZone } = startupSetting(plugins, turnStatsPlugin);
  // 跨會話引用那一列：候選上限在下面建 `SessionReferenceCandidates` 時給，引用上限與預算經 handler 交給每條 thread 的 pump。
  // 這一列在必掛名單上（寫壞整個起不來）也關不掉，所以 `startupSetting` 讀到的一定是清單上那一列，不會是「關掉的列回預設」。
  const sessionReference = startupSetting(plugins, sessionReferencePlugin);
  // thread 數上限（保險絲第 2 級）。**server 的性質**：`threads` 表一台伺服器一張，檢查在 `createWireHandler` 的
  // `threadFor` 裡，所以值在這裡解、往下傳一份。出廠開著、關不掉（`settings/thread-capacity.ts`）。
  const threadCapacity = startupSetting(plugins, threadCapacityPlugin);
  // 會話日誌額度：serve 的存放處與引用候選逐格開的共用這一本。`thread-capacity` 的 `sessionLogBudgetMiB` 不寫就自動算——
  // 等第一次用到（最晚是下面起動披露那一行）才算，起動披露之前沒有請求讀過日誌的話，那時 RSS 是 serve 起動完的底；
  // 寫了就固定，`0` 是不限。
  const configuredLogBudgetMiB = threadCapacity.sessionLogBudgetMiB;
  const sessionLogBudget =
    options.sessionLogBudget ?? sessionLogBudgetFromSetting(configuredLogBudgetMiB);
  // 目標續行的操作者上限：人每授權一次最多續行幾輪。關掉那一列就只剩目標自己那條；`--no-goal-driver` 時不起作用。
  // **掛沒掛先問**：`startupSetting` 對關掉的列回 schema 預設，不先問會把關掉讀成 20。
  const goalRoundCap: GoalRoundCap | undefined = startupEntryMounted(plugins, goalRoundCapPlugin)
    ? { limit: startupSetting(plugins, goalRoundCapPlugin).limit, source: GOAL_ROUND_CAP_SOURCE }
    : undefined;
  // 一輪的時鐘：主對話與背景子代理的每一輪各自起算，到點照停止鍵的路中止。關掉那一列就是不限，同 goal-round-cap 要先問掛沒掛。
  const turnClock: TurnClock | undefined = startupEntryMounted(plugins, turnTimeoutPlugin)
    ? { timeoutMs: startupSetting(plugins, turnTimeoutPlugin).timeoutMs }
    : undefined;
  // 已刪除存放區：路徑與寬限天數起動期讀一次。落盤關掉就沒有會話可刪，不接。啟動先恢復意圖，再看路徑有沒有被改過。
  const deletionStore = startupSetting(plugins, threadDeletionStorePlugin);
  const deletedDefaultRoot = join(resolveHarnessHome(env), DELETED_STORE_DIR_NAME);
  const deletedStoreRoot = deletionStore.path ?? deletedDefaultRoot;
  // 刪除要先放手寫入方（`releaseWriter`）：handler 晚一步才建，所以經由這個參照取，請求進來時一定已經建好。
  let labelBackfill: LabelBackfill | undefined;
  const wireHandlerRef: { current?: ReturnType<typeof createWireHandler> } = {};
  const threadDeletions =
    sessionLogDir === undefined
      ? undefined
      : new ThreadDeletions({
          home: resolveHarnessHome(env),
          sessionsRoot: sessionLogDir,
          deletedRoot: deletionStore.path ?? deletedDefaultRoot,
          graceMs: graceMsOfDays(deletionStore.graceDays),
          now: () => Date.now(),
          warn,
          releaseWriter: async (threadId, limit) => {
            const handler = wireHandlerRef.current;
            if (handler === undefined) throw new Error('wire handler 還沒建好，不能放手寫入方');
            // 補貼正在做這一條就先讓開，不然要等它整條做完。
            await labelBackfill?.yieldThread(threadId);
            await handler.releaseWriter(threadId, limit);
          },
        });
  // 恢復只在前台（或單行程）做：對話行程是前台起的，同一份意圖由前台收，子行程不搶著恢復。
  if (threadDeletions !== undefined && options.conversation === undefined) {
    const startup = await runDeletionStartup(threadDeletions, deletedDefaultRoot);
    if (startup.recovered !== undefined) {
      warn(
        `[已刪除存放區] 啟動時恢復了一件未完成的${startup.recovered.kind === 'delete' ? '刪除' : '復原'}（${startup.recovered.threadId}）`,
      );
    }
    if (startup.warning !== undefined) warn(startup.warning);
  }
  // 記憶體量具：只讀只講，預設關閉（`reportIntervalMs: 0`），開了才在起動尾端起，見 `memory-gauge.ts`。
  const memoryGaugeConfig = startupSetting(plugins, memoryGaugePlugin);
  const downlink = startupSetting(plugins, downlinkPlugin);
  // 探針與指標：探針預設開，指標預設關。路由與披露在下面，token 檔在瀏覽器密鑰之後讀。
  const opsConfig = startupSetting(plugins, opsEndpointsPlugin);
  // 嵌入換票：沒有嵌入方就沒有這條路由。憑證檔與稽核紀錄在瀏覽器密鑰之後讀。
  const embedLoginConfig = startupSetting(plugins, embedLoginPlugin);
  // 圖片轉碼的併發上限：一個行程一份限流器，交給下面的附件儲存。出廠 2、關不掉（`settings/attachment-images.ts`）。
  const attachmentImages = startupSetting(plugins, attachmentImagesPlugin);
  // 宿主頁工具的免核准名單：只有嵌入版的 thread 用，關掉這一列是空名單、每支都問（`settings/host-tools.ts`）。
  const hostToolsConfig = startupSetting(plugins, hostToolsPlugin);
  // **先照每條 thread 那一次組一份，組完就收**。上面那幾列只驗了自己的設定；其餘每一列的設定、重名、
  // `requires` 缺件、`apply` 裡的值檢查（例如 `tool-result-pruner` 的門檻），不組一次就不會發生，而 serve 的
  // agent 是每條 thread 才組的——不先組這一次，伺服器照樣起來，每個開對話的人才各撞一次，伺服器日誌一行都沒有。
  // 跟下面 `createAgent` 同一個函式、同一組參數，不帶續接，失敗的處理跟 CLI 那一刻（`assembly-root.ts` 的 `createCliAgent`）
  // 同一套：可少掛的列掉了印警告、照樣起來，其餘原樣拋（見下面「判第二次」那段）。
  //
  // **偏離登記**：我們的 Cordis 樹上只有相容層與入口兩列，清單上的
  // 列不在樹上：agent 一條 thread 一份（見檔頭），這個形狀在這之前就在，不是基座表達不出來。退到這裡：形狀不動，
  // 啟動時多組一次、驗完就收，代價是每一列的 `apply` 多跑一遍。
  //
  // **位置是承重的**：在讀或建瀏覽器會話密鑰與開始聽之前，起不來的那一次什麼都還沒留下。收掉失敗也拋，同 CLI
  // 那條：組得起來卻收不乾淨，可能有子行程還活著（`cli-dispose-failure.fixture.ts`）。
  //
  // **掉了哪幾列在這裡判第二次**，同 CLI 那一次組裝：清單上可少掛的列 `apply` 失敗、`requires` 缺件、撞名，
  // 只讓它掉；必掛的、組裝點自己加的外掛掉了，換成跟第一次同一種 `StartupError`。兩次合起來印一段到伺服器日誌，
  // 只印這一次，在開始聽之前。
  // **錨定估算的帳**：一台 server 一本，下面每條 thread 的組裝都傳同一本，借錨才跨得過 thread。
  // 型錄上宣告逐位切詞的模型按位數估，其餘照 o200k。
  const tokenAnchorBook = new TokenAnchorBook({
    singleDigitModels: singleDigitModelIds(liveModel.models),
  });
  const historyShadowLogger = serverLogOut.logger('history-shadow');
  const historyShadow = createHistoryShadowTally((outcome) => {
    historyShadowLogger.debug(`${outcome.kind}：${outcome.detail ?? ''}`);
  });
  // **組 agent 經 Cordis 樹上的相容層**：根在試組之前才建，前面每一個錯誤的時刻與字都不變；每條 thread 用同一份服務。
  const assembly = await root.boot('serve', {
    plugins,
    ...(options.cwd !== undefined && { cwd: options.cwd }),
  });
  // `skill.list` 在每條 thread 的閉包裡讀它：`root` 是 `let`，進閉包就失去收窄。
  const tree = root.tree;
  const trialInvocation = {
    ...invocation,
    liveModel,
    ...(requestGate !== undefined && { requestGate }),
    credentials,
    threadTitle,
    threadTitleLlm,
    turnLabels,
    optionalEntries,
  };
  const trial = await assembly
    .create(
      trialInvocation,
      // per-thread 的對話行程與前台，試組都不在這一個行程裡自己連 MCP server；對話行程也不等還沒接上的宿主：用試組專用的門面，見 `mcp-trial-host-bridge.ts`。
      {
        session: {
          ...(tree.awaitingKernel && { kernelRowsPending: true }),
          mcpPool,
          ...((options.conversation?.hostBridge !== undefined || options.front !== undefined) && {
            hostBridge: TRIAL_HOST_BRIDGE,
          }),
        },
      },
    )
    .catch(async (error: unknown) => {
      if (!(error instanceof AssemblyDropError)) throw error;
      const startupError = startupErrorFrom(loaded, error, audit);
      failureRecorder.note(failedRowsOf(startupError.dropped, undefined), 'startup');
      throw startupError;
    });
  await trial.dispose();
  failureRecorder.note(failedRowsOf(assemblyDropsOf(loaded, trial.dropped), undefined), 'startup');
  // serve 實際跑在組合模式嗎：看起起來的是哪一種行程，旗標蓋過設定的結果已經反映在裡面。
  const compositionMode = compositionModeOn(
    options.front !== undefined || options.composition !== undefined ? 'per-thread' : 'single',
    startupSetting(plugins, processModelPlugin),
  );
  for (const line of startupWarning(
    loaded,
    assemblyDropsOf(loaded, trial.dropped),
    trial.warnings,
    compositionMode || options.conversation?.kernel === true,
  )) {
    warn(line);
  }
  // **試組掉了的列帶進每條 thread 的組裝，直接算沒掛**：不重試、不每條各印一次。
  // 每條 thread 重讀清單：那一列的設定一改，
  // 下一條 thread 重新試它；沒改就照樣標成 `disabled: true`，跟讀清單那一次設定驗不過的列同一個做法。
  const trialDropped = new Set(trial.dropped.map(({ entry }) => entry));
  // **每條 thread 組裝時重讀清單**：同一個函式、同一組參數，新 thread 看得到 home 層改過的列與組裝期設定。
  // 起動期讀一次的列到重啟才生效，重讀時看到值變了就記「已儲存，待重啟」；這份名單就是上面 `startupSetting`／
  // `startupEntryMounted` 讀的那幾列。規則與偏離登記見 `thread-plugin-list.ts`。
  //
  // **已儲存 vs 執行中的對照寫成 home 底下一份 JSON 檔**：啟動時一次、之後每次重讀一次。不開 wire 路由——
  // 還沒有管理員身分，`/threads` 底下每個登入的人都看得到。檔裡不帶設定值也不帶 drop 原文，理由與偏離登記見
  // `plugin-snapshot.ts`；路徑與讀法見 `docs/reference/plugin-files.md`〈對照快照〉。
  const snapshotWriter = createPluginSnapshotWriter({ path: pluginSnapshotPath(env), log, warn });
  // **活著的設定版本的版本字串用 `config-hash-key.json` 那把鍵**，跟會話日誌 header 的 `configHash` 同一把：
  // 設定值不進檔，改了又改回來是同一版。**落盤關掉就不取**（同 `headerMetadataOf`：關掉落盤的啟動不該在 home 底下建鍵檔），
  // 鍵讀不到或落在工作區底下也只講一次、不帶 `live`；快照其餘照舊。
  const liveVersionKey =
    sessionLogDir === undefined || options.conversation !== undefined
      ? undefined
      : await loadConfigHashKey({
          env,
          ...(invocation.workspace !== undefined && { workspace: invocation.workspace }),
          cwd,
        }).catch((error: unknown) => {
          warn(`[對照快照] 這一次不列活著的設定版本：${errorMessage(error)}`);
          return undefined;
        });
  const rowGaps = new RowGaps();
  const threadPluginList = createThreadPluginList({
    ...(pluginFailureOutbox !== undefined && {
      onGaps: (gaps: readonly RowGap[]) => pluginFailureOutbox.noteGaps(gaps),
      onResults: (results: AssemblyResults) => pluginFailureOutbox.noteResults(results),
    }),
    ...(options.front !== undefined && { toldGaps: rowGaps }),
    kernelRows: tree.composition,
    startupTime: { startedAt: loadStartedAt, endedAt: loadEndedAt },
    mcpDigestsOnDisk: () =>
      mcpDigestsOnDisk({
        serve: true,
        env,
        ...(invocation.patches !== undefined && { patches: invocation.patches }),
      }),
    load: (warn) =>
      loadDefaultPlugins(
        {
          serve: true,
          env,
          ...(invocation.patches !== undefined && { patches: invocation.patches }),
          warn,
        },
        { tree: root.tree },
      ),
    startup: loaded,
    trialDropped,
    trialDrops: assemblyDropsOf(loaded, trial.dropped),
    recorder: failureRecorder,
    audit,
    composition: compositionMode,
    // 起動期讀的那幾列：名單與分類表同一份（`plugin-row-classes.ts`），上面 `startupSetting` 那幾行讀的就是它們。
    startupRead: STARTUP_READERS,
    ...(options.front !== undefined && {
      startupReadEffect:
        '這一列在每個對話行程起動時讀一次：之後起來的對話行程用新值，已經起著的（含預熱池）照舊，要全部生效就重啟 serve',
    }),
    log: options.conversation === undefined ? log : () => {},
    warn: options.conversation === undefined ? warn : () => {},
    publishSnapshot: async (snapshot) => {
      if (options.conversation === undefined) await snapshotWriter.publish(snapshot);
    },
    ...(liveVersionKey !== undefined && {
      liveVersions: { sign: (signature: string) => hmacHashOf(signature, liveVersionKey) },
    }),
    ...(options.conversation !== undefined && { liveVersions: {} }),
  });
  // per-thread 的前台：thread 組在對話行程裡，綁著哪幾列由 `front-plugins.ts` 問來、綁進這張表，快照照樣列。
  options.front?.plugins.bindWith((threadId, bindings, ask) =>
    threadPluginList.bindElsewhere(threadId, bindings, ask),
  );
  if (options.front !== undefined) {
    wireFrontPluginFailures(
      options.front.pluginFailures,
      threadPluginList,
      failureRecorder,
      warn,
      rowGaps,
    );
  }
  // 啟動那一份先寫下去（檔在 server 起來之前就在），摘要留到下面啟動那幾行印完再記，不插在網址前面。
  const startupSnapshot = threadPluginList.snapshot();
  const startupSnapshotWritten =
    options.conversation === undefined &&
    (await snapshotWriter.publish(startupSnapshot, { announce: false }));
  // 啟動那幾行裡的「plugin：」不列掉了的列，兩次掉的都不列。
  const droppedEntries = new Set([
    ...loaded.dropped.flatMap((drop) => drop.entry ?? []),
    ...trialDropped,
  ]);
  // 遙測的答案也在這一次定下來，印在下面啟動那幾行裡：每條 thread 掛的是同一份清單，答案每條都一樣。
  const telemetrySharing = trial.telemetrySharing;
  // 對話行程不建：登入只在前台，它用入口驗過目錄的那一支；也就不讀瀏覽器會話密鑰。
  // 身分對應表：有嵌入方就要有，檔不在、權限過寬、不合規都起不來。只在前台讀：換票與嵌入 cookie 都只在前台。
  // 換票、兌換、驗嵌入 cookie 都查它。
  const embedIdentitiesFile = join(resolveHarnessHome(env), EMBED_IDENTITIES_FILE);
  const embedIdentityTable =
    options.conversation !== undefined || embedLoginConfig.embedders.length === 0
      ? undefined
      : EmbedIdentityTable.load(
          embedIdentitiesFile,
          embedLoginConfig.embedders.map(({ id }) => id),
          { warn },
        );
  // 嵌入 cookie只在有嵌入方時驗，只認設定裡還在的嵌入方、表上還在的對應：拿掉嵌入方重啟之後，或從表上拿掉一個人之後，
  // 還沒到期的嵌入 cookie 也一起失效。
  let embedCookies: EmbedSessionCookies | undefined;
  const listening: ServeListening =
    options.conversation === undefined
      ? await (async () => {
          const secret = await loadOrCreateBrowserSessionSecret(resolveHarnessHome(env));
          if (embedIdentityTable !== undefined) {
            embedCookies = new EmbedSessionCookies(
              secret,
              embedLoginConfig.cookieMaxAgeSeconds,
              embedLoginConfig.embedders.map((embedder) => embedder.id),
              embedIdentityTable,
            );
          }
          const store = AccountStore.load(join(resolveHarnessHome(env), ACCOUNTS_FILE), {
            policy: accountPolicy,
          });
          return {
            kind: 'front' as const,
            accounts: { store, sessions: new LoginSessions(secret, accountSession, store) },
          };
        })()
      : { kind: 'conversation', mode: options.conversation };
  const auth: WireAuth =
    listening.kind === 'front'
      ? frontAuth(listening.accounts.sessions, embedCookies)
      : listening.mode.auth;
  // 指標的 bearer token：只有打開指標才讀或建，**在開始聽之前**——權限過寬、內容認不得就讓 serve 起不來，不覆寫，同上面那把瀏覽器密鑰。
  const metricsTokenFile = join(resolveHarnessHome(env), METRICS_TOKEN_FILE);
  const metricsEnabled = opsConfig.metrics.enabled && options.conversation === undefined;
  // 對話行程不出指標，回合失敗推給前台計數（`front-turn-failures.ts`）；前台的指標關著就不留。
  const turnFailureOutbox =
    opsConfig.metrics.enabled && options.conversation !== undefined
      ? new TurnFailureOutbox()
      : undefined;
  const metricsToken = metricsEnabled
    ? await loadOrCreateMetricsToken(opsConfig.metrics.tokenFile ?? metricsTokenFile)
    : undefined;
  // 嵌入方的服務憑證與換票稽核：只在前台、而且有嵌入方才讀，**在開始聽之前**——權限過寬、內容認不得就起不來，同指標的 token。
  const embedCredentialFiles =
    options.conversation === undefined
      ? embedLoginConfig.embedders.map((embedder) => ({
          id: embedder.id,
          file:
            embedder.credentialFile ??
            join(resolveHarnessHome(env), `embed-credential-${embedder.id}`),
        }))
      : [];
  assertDistinctSecretFiles([
    ...embedCredentialFiles.map(({ id, file }) => ({ label: `嵌入方 ${id} 的服務憑證檔`, file })),
    ...(metricsEnabled
      ? [{ label: '指標 token 檔', file: opsConfig.metrics.tokenFile ?? metricsTokenFile }]
      : []),
  ]);
  const embedders: EmbedderCredential[] = [];
  for (const { id, file } of embedCredentialFiles) {
    embedders.push({
      id,
      credential: await loadOrCreateBearerTokenFile(file, {
        label: `嵌入方 ${id} 的服務憑證檔`,
        resetHint: '嵌入方的後端要換新的憑證',
      }),
    });
  }
  let embedAudit: EmbedAudit | undefined;
  let accountAudit: AccountAudit | undefined;
  // 補貼的交件匣（#3950）：只在有帳號稽核的前台、帶 `--live`、`turn-label-llm` 掛著、有落盤時收件。
  let stopBackfillSpool: (() => Promise<void>) | undefined;
  let mcpAdminHost: McpAdminHost | undefined;
  // 這台所有還掛著的每輪標籤：收尾一開始一次停下，不等 handler 關掉時各自 `detach`。
  const liveTurnLabels = turnLabelRegistry();
  let accountRoutes: AccountRoutes | undefined;
  let embedRoutes: { readonly login: EmbedLogin; readonly session: EmbedSession } | undefined;
  const webDist = options.webDist ?? resolveWebDist();
  // 釘選與封存兩個集合：home 底下一個檔，**啟動時就讀**——壞檔（版本、格式、權限）讓 serve 起不來，不覆寫，
  // 跟上面那把瀏覽器密鑰同一個處置。沒落盤時不開：釘選一條重啟就消失的 thread 沒有意義，見下面 `createWireHandler` 的註解。
  // 對話行程（per-thread）只讀、跟著前台寫的檔走：寫的只有前台一個，封存閘門要在前台寫完的下一次問就生效。
  const threadOrganization =
    sessionLogDir === undefined
      ? undefined
      : options.conversation === undefined
        ? await ThreadOrganization.open(resolveHarnessHome(env))
        : await ThreadOrganization.follow(resolveHarnessHome(env), warn);
  // 上傳的檔案存在 harness home 底下、會話日誌之外。只解析路徑，第一次上傳才建目錄。
  // home 以上的祖先開不了、略過那一層 fsync 時，講在伺服器日誌。
  const attachmentStore = new AttachmentStore(attachmentsRootOf(resolveHarnessHome(env)), {
    warn,
    imageCompressionConcurrency: attachmentImages.imageCompressionConcurrency,
  });

  const threadHostBridge = options.conversation?.hostBridge ?? options.composition?.hostBridge;
  const openApprovalLink = options.conversation?.approval;
  const approvalJudge =
    openApprovalLink === undefined || invocation.agentLoop !== 'native'
      ? undefined
      : createCompositionApprovalJudge(openApprovalLink(), warn);

  // **會話根按目錄分，一個專案一格**。一條
  // thread 一個檔落在那一格裡，檔名就是 thread id，所以重開 server 之後同一條 thread 找得
  // 回自己那一份。CLI 那條每次開一個 run 目錄：它的 root 固定叫 `cli`，放在固定的
  // 地方會每次都撞；serve 的 root 是 thread id，本來就全域唯一。subagent 那幾份的 id 是
  // `<thread>/<LangGraph task id>`，而 task id 由當下那顆 checkpoint 的 id 算出來
  // （`uuid5(…, checkpoint.id)`，checkpoint id 是帶時間與亂數的 `uuid6`），跨行程不會重複。
  const sessionLogLink = options.conversation?.sessionLog ?? options.composition?.sessionLog;
  const localSessionStore =
    sessionLogDir === undefined
      ? undefined
      : openJsonlSessionStore({
          directory: join(sessionLogDir, projectKey(cwd)),
          logBudget: sessionLogBudget,
          // 後端講話（例如這個平台拿不到寫租約）走伺服器日誌，前綴同協調器那條。
          warn: (message) => {
            warn(`[會話日誌] ${message}`);
          },
          onWritten: (id) => threadIndex?.touch(id),
        });
  const sessionStore =
    localSessionStore === undefined || sessionLogLink === undefined
      ? localSessionStore
      : createCompositionSessionStore(
          localSessionStore,
          sessionLogLink,
          options.conversation?.logHandles,
        );
  // 會話列表讀記憶體裡的索引。這個行程寫過的（上面那一行）、刪除與復原（`touchingIndex`）、per-thread 對話行程有動靜的
  // 與轉送過去的（下面前台的 `ThreadFeed` 與 `onForwarded`）都標起來，下一次列表先重讀；其餘靠背景重掃。
  const threadIndex =
    sessionStore === undefined
      ? undefined
      : createThreadIndex(sessionStore, {
          cwd,
          title: threadTitle,
          revalidateAfterMs: THREAD_INDEX_REVALIDATE_MS,
          warn: (message, error) => {
            warn(`[列表] ${message}：${errorChain(error)}`);
          },
          ...(options.front !== undefined && {
            beforeReread: flushLiveThreadsOverSocket(
              options.front.supervisor,
              options.front.forwarder,
              warn,
            ),
          }),
        });
  // 對話行程（per-thread）不先建：列表由前台回，它只在真的被問到時才建。
  if (options.conversation === undefined) threadIndex?.warm();
  // 落盤確認讀回比對用的 store：樹上 `session-durability` 那一列在讀清單時依清單掛上，做法在被呼叫當下才讀它。
  if (sessionStore !== undefined) root.tree.bindDurableStore(sessionStore);
  // **每條新 thread 的私有可寫根與唯讀共用區**。「thread（連同它的 header）→ 放在哪裡」整台一份：新 thread 在基底底下配一個目錄，
  // 續接照 header 分類（`thread-roots.ts` 檔頭有表）。測試接縫 `workspaceRootOf` 給了就換成固定的那一支（沒有私有根，續接守衛逐字比）。
  const sharedWorkspaceRoot = resolveWorkspaceRoot(invocation.workspace, cwd);
  const threadRootsBase = resolveThreadRootsBase(env);
  if (options.workspaceRootOf === undefined && sharedWorkspaceRoot !== undefined) {
    // 基底不能跟 `--workspace`、工具結果暫存根、附件根、會話日誌目錄重疊（兩個方向）；排在開始聽之前，起不來的訊息點名是哪一對。
    await assertThreadRootsBaseSeparate({
      base: threadRootsBase,
      others: [
        { label: '--workspace', path: sharedWorkspaceRoot },
        { label: '工具結果暫存根', path: stashRoot },
        { label: '附件根', path: attachmentsRootOf(resolveHarnessHome(env)) },
        ...(sessionLogDir === undefined ? [] : [{ label: '會話日誌目錄', path: sessionLogDir }]),
      ],
    });
    // 基底（或還沒有基底時的 home）的擁有者與權限現在就驗，壞了起不來，不等第一條新 thread 才拋。
    verifyThreadRootsBase(threadRootsBase);
    const warnMemorySources = async (sources: readonly string[]): Promise<void> => {
      for (const line of await memorySourceWarnings(sources, sharedWorkspaceRoot)) warn(line);
    };
    await warnMemorySources(trial.memorySources);
    root.tree.onKernelMemorySource = (path) => void warnMemorySources([path]);
    // 落盤關掉：沒有 header、不能續接、沒有會話鑰匙，新 thread 的可寫根是記憶體，`--workspace` 照樣唯讀掛成共用區（偏離 2 的延伸）。
    // **照實講**，不靜靜收下：`--sandbox` 在這個組合下一個位元組都影響不到（可寫根不在磁碟上，共用區固定唯讀），所以直接拒絕（同 `parseSandboxMode`
    // 沒配 `--workspace` 的理由）；其餘不適用的（`present`、`@` 列檔、改動摘要、`/permission` 的檔案政策）跟沒給 `--workspace` 一樣，在這一行講明。
    if (sessionStore === undefined) {
      if (invocation.sandbox !== undefined) {
        throw new Error(
          '--sandbox 要配落盤：會話日誌落盤關掉時，每條 thread 的可寫根是記憶體（--workspace 只以唯讀共用區掛上），' +
            '圍堵那道 fence 不在路徑上，這個模式一個位元組都影響不到。要嘛開著落盤，要嘛不要給 --sandbox。',
        );
      }
      warn(
        '[私有根] 會話日誌落盤關掉（沒有 header、不能續接）：每條 thread 的可寫根只在記憶體裡，重啟就沒了；--workspace 以唯讀共用區掛在 ' +
          `${SHARED_WORKSPACE_PREFIX}。檔案不落磁碟、沒有圍堵：present、@ 列檔、改動摘要與檔案政策（--sandbox、/permission）跟沒給 --workspace 一樣不適用。`,
      );
    }
  }
  const placeThread =
    options.workspaceRootOf !== undefined
      ? createFixedThreadPlacer(options.workspaceRootOf)
      : createThreadPlacer({
          sharedRoot: sharedWorkspaceRoot,
          base: threadRootsBase,
          sessionKeyOf:
            sessionStore === undefined
              ? undefined
              : (threadId) => `${sessionStore.directory}\0${threadId}`,
        });
  // 崩潰留在私有根的原子寫入暫存：只有私有根這條路才有，續接時排一次背景掃描。
  const orphanStaging =
    options.workspaceRootOf === undefined &&
    sharedWorkspaceRoot !== undefined &&
    sessionStore !== undefined
      ? launchOrphanStagingSweeper(shutdownOwner, {
          base: threadRootsBase,
          startedAtMs: serveStartedAtMs,
          warn,
        })
      : undefined;
  // **新建的 header 帶建置版本、插件清單與設定雜湊**：鍵與建置版本是 server 的性質，起動期讀一次；清單與雜湊
  // 是那條 thread 組裝時重讀的那一份，跟 `--dump-config` 同源。落盤關掉就不算。
  const headerMetadataOf =
    sessionStore === undefined
      ? undefined
      : await createSessionHeaderMetadataResolver({
          env,
          ...(options.conversation !== undefined && { readOnlyKey: true }),
          ...(invocation.workspace !== undefined && { workspace: invocation.workspace }),
          cwd,
          warn: (message) => {
            warn(`[會話日誌] ${message}`);
          },
        });

  // 一台 server 一份索引：對帳與查詢在它裡面排隊。沒接落盤時照樣建，搜尋回空（沒有東西可搜）。
  const threadSearch =
    threadSearchMounted && options.conversation === undefined
      ? new ThreadSearch({
          cwd,
          openAt: threadSearchConfig.openAt,
          ...(sessionStore !== undefined && { store: sessionStore }),
          // 活的 thread 讀記憶體：表在下面建的 handler 手上，搜尋只經 handler 進來，叫到時它一定在了（同 `OpsMetrics` 那一支）。
          liveThreads: () => handler.liveThreads(),
          ...(options.front !== undefined && {
            beforeList: flushLiveThreadsOverSocket(
              options.front.supervisor,
              options.front.forwarder,
              warn,
            ),
          }),
        })
      : undefined;
  // `startup` 在這裡載入 `node:sqlite`，載不起來就不開 server：設定說要一起來，那就在什麼都還沒起來時講。
  await threadSearch?.open();
  const statsThreads: TurnStatsThreads =
    options.front === undefined
      ? localStatsThreads({
          // handler 在下面才建；查詢只經它進來，叫到時一定在了。
          liveThreads: () => handler.liveThreads(),
          flushThread: (threadId) => handler.flushThread(threadId),
          runningThreads: () => handler.runningThreads(),
        })
      : statsThreadsOverSocket(options.front.supervisor, options.front.forwarder, (threadId) =>
          options.front?.feed.running(threadId),
        );
  const turnTopics = async () => (await readTurnTopics(resolveHarnessHome(env))).topics;
  // 每題一列的統計表：只有前台（或單行程）一份，讀日誌與查詢都在它自己的 worker。開始聽之後才在背景整理。
  const turnStats =
    options.conversation === undefined
      ? new TurnStatsService({
          ...(localSessionStore !== undefined && {
            table: {
              file: join(resolveHarnessHome(env), TURN_STATS_FILE),
              sessionsDir: localSessionStore.directory,
              deletedDir: join(deletedStoreRoot, projectKey(cwd)),
              deletionsFile: join(resolveHarnessHome(env), THREAD_DELETIONS_FILE),
              projectKey: projectKey(cwd),
              cwd,
              timeZone: statsTimeZone,
              title: threadTitle,
            },
          }),
          timeZone: statsTimeZone,
          threads: statsThreads,
          topics: turnTopics,
          warn,
        })
      : undefined;

  const sessionReferenceCandidates =
    sessionLogDir === undefined
      ? undefined
      : new SessionReferenceCandidates({
          rootDir: sessionLogDir,
          cwd,
          title: threadTitle,
          limit: sessionReference.candidateLimit,
          warn,
          openStore: (directory: string) =>
            openJsonlSessionStore({ directory, logBudget: sessionLogBudget }),
          liveEvents: (sessionId) => handler.liveSessionEvents(sessionId),
        });

  // 閒置逐出：沒有 `sessionStore` 就是沒落盤，撤掉的 thread 回不來，所以一律不逐出；設成 0 是管理者關掉逐出。
  // 兩種都不把 T 傳下去——handler 收到 0 會把每條閒著的 thread 在下一次掃描就撤掉。
  // 下面啟動那一段會講是哪一種。
  const idleEvictMs =
    sessionStore === undefined || threadCapacity.idleEvictAfterMs === 0
      ? undefined
      : threadCapacity.idleEvictAfterMs;

  /**
   * 冷讀一條會話的 header（`open(id, 'read')`：不拿租約、不寫檔）；**只吞「找不到」**（回 `undefined`），其他讀不了的原樣拋，
   * 不吞成別的意思。子代理會話閘的兩個入口（`createAgent` 的第一道、`run.cancel` 的檢查）與嵌入連線的 `storedAccess` 共用。
   */
  const coldSessionHeader = async (threadId: string): Promise<StoredSessionHeader | undefined> => {
    if (sessionStore === undefined) return undefined;
    try {
      return (await sessionStore.open(threadId, 'read')).header;
    } catch (error: unknown) {
      if (error instanceof SessionNotFoundError) return undefined;
      throw error;
    }
  };

  /**
   * 這一版讀不懂的日誌（{@link SessionFormatUnsupportedError}）：原始檔在哪裡記進伺服器日誌，錯原樣往外拋。
   * **路徑只到這裡**：錯誤訊息不帶路徑，這一行是管理者找得到原始檔的地方。
   */
  const noteRefusedLog =
    (threadId: string) =>
    (error: unknown): never => {
      if (error instanceof SessionFormatUnsupportedError && error.location !== undefined) {
        warn(
          `[會話日誌] thread ${threadId} 的日誌這一版讀不了，原始日誌在 ${error.location.path}：${error.message}`,
        );
      }
      throw error;
    };

  // serve 自己的 `close()` 開始了沒：`/readyz` 在 server 關掉之前就要回 503。
  let closing = false;
  // 只列 serve 自己寫進去的地方；`--session-log`、工具結果暫存根可以不在 home 底下，算在 home 這一區。
  // `--workspace` 不列：對新 thread 是唯讀共用區，它滿了或在唯讀檔案系統上都不影響寫入，列了可能一直 503；舊 thread 仍寫它，撞滿時只有工具與輪次的失敗看得到。
  const storageProbe = new StorageProbe({
    areas: {
      home: [
        resolveHarnessHome(env),
        stashRoot,
        ...(sessionLogDir === undefined ? [] : [sessionLogDir]),
      ],
      'thread-roots': [threadRootsBase],
    },
    warn,
  });
  const front = options.front;
  const opsMetrics = metricsEnabled
    ? new OpsMetrics(() => ({
        ...opsThreadGauges(
          {
            threadCount: () => handler.threadCount(),
            closingCount: () => handler.closingCount(),
            maxThreads: threadCapacity.maxThreads,
          },
          front,
        ),
        storageFull: storageProbe.full,
      }))
    : undefined;
  if (opsMetrics !== undefined) {
    front?.turnFailures.countWith((code, count) => opsMetrics.recordTurnFailure(code, count));
  }
  const streamCookies = embedCookies;
  const embedStreamGuard: EmbedStreamGuard | undefined =
    streamCookies === undefined
      ? undefined
      : {
          recheck: (headers: Headers) => streamCookies.recheckOpenStream(headers),
          audit: () => embedAudit,
        };
  // per-thread 的前台：全域下行照下行那一列的上限建，由 `FrontFeed` 把每個對話行程的線接進來。
  const frontThreadFeed =
    options.front === undefined
      ? undefined
      : new ThreadFeed({
          maxQueuedBytes: downlink.maxQueuedBytes,
          warn,
          // 寫日誌的是對話行程，這個行程的存放處看不到；它們講的每一件都讓列表下一次重讀那一條。
          onActivity: (threadId) => threadIndex?.touch(threadId),
        });
  if (frontThreadFeed !== undefined) options.front?.feed.connect(frontThreadFeed);
  const handler = createWireHandler({
    // 刪除會話的閘門：刪除中或已刪的不組起來、不觀察。
    deletionGate:
      threadDeletions === undefined
        ? undefined
        : {
            hiddenReason: (threadId) => threadDeletions.hiddenReason(projectKey(cwd), threadId),
            hiddenIds: () => threadDeletions.hiddenThreadIds(projectKey(cwd)),
          },
    // 刪除、復原與已刪除清單：綁本專案格，協定層不認得 projectKey。
    threadDeletion:
      threadDeletions === undefined
        ? undefined
        : touchingIndex(threadDeletionPortFor(threadDeletions, projectKey(cwd)), threadIndex),
    auth,
    trustedHosts: invocation.trustedHosts,
    ...(invocation.host !== undefined && { bindHost: invocation.host }),
    ...(invocation.tls !== undefined && { scheme: 'https:' as const }),
    // 已開的嵌入版下行每秒重驗、記 stream／access。稽核檔在下面的 try 裡才打開，所以用時才取。
    ...(embedStreamGuard !== undefined && { embedStreams: embedStreamGuard }),
    // 附件儲存：上傳路徑存進這裡；每條 thread 的 agent 另外掛一條唯讀路由給模型讀（見下面 `attachments`）。
    attachments: attachmentStore,
    deliverableLimits,
    toolTextLimits,
    threadTitleLimits: threadTitle,
    projectionFlushMs: projectionFlush.flushMs,
    downlinkMaxBytes: downlink.maxQueuedBytes,
    ...(turnClock !== undefined && { turnClock }),
    maxThreads: threadCapacity.maxThreads,
    ...(invocation.agentLoop !== undefined && { agentLoop: invocation.agentLoop }),
    // 閒置逐出（保險絲第 1 級）：**只有落盤開著、而且不是 0 才傳**。沒有落盤的日誌只在記憶體裡，撤掉就沒了；啟動時
    // 印一行講是哪一種（下面「thread 上限」那一段）。撤完重寫 `plugin-snapshot.json`：放掉 live 綁定只動記憶體，檔要這裡補。
    ...(idleEvictMs === undefined || options.conversation !== undefined
      ? {}
      : {
          idleEvictMs,
          onThreadEvicted: () => threadPluginList.republishSnapshot(),
        }),
    // 前台：手上沒有 thread。封存問的「還有什麼在跑」與停、全域下行、列表的在跑，都從那條的對話行程來（`front-wire.ts`、`front-feed.ts`）。
    ...(options.front !== undefined && {
      threadActivityElsewhere: threadActivityOverSocket(
        options.front.supervisor,
        options.front.forwarder,
      ),
      threadAccessElsewhere: threadAccessOverSocket(
        options.front.supervisor,
        options.front.forwarder,
      ),
      ...(frontThreadFeed !== undefined && { threadFeed: frontThreadFeed }),
      runningElsewhere: (threadId: string) => options.front?.feed.running(threadId),
    }),
    // 對話行程：只認綁著的那一條；逐出由監督行程決定，上面那格不傳。快照歸前台寫，綁著哪幾列由前台來問。
    ...(options.conversation !== undefined && {
      reportEmbedRefusals: true,
      frontClosing: forwardedFromClosingFront,
      boundThread: options.conversation.boundThread,
      liveBindings: (threadId: string) => threadPluginList.liveBindings(threadId),
      ...(turnFailureOutbox !== undefined && { turnFailures: () => turnFailureOutbox.stream() }),
      ...(pluginFailureOutbox !== undefined && {
        pluginFailures: {
          stream: () => pluginFailureOutbox.stream(),
          ackBody: (body: unknown) => pluginFailureOutbox.ackBody(body),
        },
      }),
      onTurn: options.conversation.onTurn,
    }),
    // 哪些事走它見 `WireHandlerOptions.warn`。
    warn,
    // 閒置逐出把一條 thread 撤出記憶體是正常狀態：info，門檻調到 warn 的主機不為它出一行。
    info: log,
    // 一輪失敗（含背景子代理）在伺服器日誌記一行 warn：thread、run、日誌第幾筆、失敗碼、供應商請求編號；不含失敗訊息本文。
    // JSON 模式同樣的格另外成鍵。**接線紅燈從 `runServe` 起量**（`turn-failed-log-wiring.test.ts`），拿掉這一行就沒有那一行日誌。
    onTurnFailed: (report) => {
      // 指標的回合失敗計數：跟下面那一行日誌共用同一個回呼，不各插一行。指標關著（`opsMetrics` 缺席）就什麼都不做。
      opsMetrics?.recordTurnFailure(report.code);
      turnFailureOutbox?.record(report.code);
      serverLogOut.serveWith(turnFailedFields(report)).warn(turnFailedMessage(report));
    },
    // **冷讀那一格**：讀的是續接那條路寫進去的同一格，只列切得過去的——`cwd` 就是續接時
    // `assertSameCwd` 比的那一個。落盤關掉就整個不給，列表那時講「列不出來」而不是「沒有」。
    ...(sessionStore === undefined
      ? {}
      : {
          listThreads: (signal: AbortSignal) => threadIndex!.list(signal),
          // 冷讀一條 thread（分叉的來源）：中斷的那一輪在記憶體補平（`readColdSession`），可見規則同列表（`isListedThread`）。
          // 只有「找不到」是 `undefined`；壞檔、版本太新照拋。
          readStoredThread: async (threadId: string) => {
            try {
              const stored = await readColdSession(sessionStore, threadId);
              return isListedThread(stored.header, cwd) ? stored : undefined;
            } catch (error) {
              if (error instanceof SessionNotFoundError) return undefined;
              throw error;
            }
          },
          // 背景子代理自己的落盤日誌：唯讀冷讀，規則見 `readStoredSubagentSession`。
          readSubagentSession: (threadId: string, runId: string) =>
            readStoredSubagentSession(sessionStore, threadId, runId),
          // 釘選與封存的存放處，與它的存在檢查：只讀 header 一份，不掃整個目錄；可見規則同列表（`isListedThread`），
          // **能釘的一定列得出來**。只有「找不到」是 `false`；壞檔、版本太新照拋——壞掉的磁碟不是「沒有這條」。
          ...(threadOrganization !== undefined && {
            threadOrganization,
            storedThreadKnown: async (threadId: string) => {
              try {
                const stored = await sessionStore.open(threadId, 'read');
                return isListedThread(stored.header, cwd);
              } catch (error) {
                if (error instanceof SessionNotFoundError) return false;
                throw error;
              }
            },
          }),
        }),
    // `@` 引用別的會話的候選：冷讀整個會話根，跨專案。落盤關掉就不給，路由那時回 `available: false`。
    ...(sessionReferenceCandidates !== undefined && {
      listSessionReferences: (
        threadId: string,
        query: string,
        signal: AbortSignal,
        visible?: SessionReferenceVisibility,
      ) => sessionReferenceCandidates.list(threadId, query, signal, visible),
      // 被 `@` 的會話怎麼讀回來：同一份索引，pump 領走那句話時用。
      sessionReferenceReader: sessionReferenceCandidates,
    }),
    // 每則訊息最多引用幾條、每條多大；預算跟著每條 thread 下一步會走的模型，見 `createWireHandler`。
    sessionReferenceSettings: sessionReference,
    // 按內容搜。沒掛那一列就不給，handler 那時一律回「沒掛」。
    ...(threadSearch !== undefined && {
      searchThreads: (query: unknown, signal: AbortSignal) => threadSearch.search(query, signal),
    }),
    // 落盤的子代理會話：`run.cancel` 不經 `createAgent`，靠這個問。
    ...(sessionStore !== undefined && {
      isSubagentSession: async (threadId: string) => {
        const header = await coldSessionHeader(threadId);
        return header !== undefined && isSubagentSessionHeader(header);
      },
    }),
    storedAccess: (threadId: string) =>
      storedAccessOf(threadId, (id) => coldSessionHeader(id).catch(noteRefusedLog(id))),
    // 會話日誌下載：帳號簿與帳號稽核都在前台。稽核檔比 handler 晚打開，所以用時才取 `accountAudit`；沒打開就拋，那一次不送。
    ...(listening.kind === 'front' &&
      localSessionStore !== undefined && {
        threadLog: {
          accountRole: (accountId: string) => listening.accounts.store.get(accountId)?.role,
          read: (threadId: string) => readSessionLogFile(localSessionStore.directory, threadId),
          recordDownload: async (record: LogDownloadRecord) => {
            if (accountAudit === undefined) throw new Error('帳號稽核紀錄沒打開');
            await accountAudit.record(record);
          },
        },
      }),
    // 一個 thread 一個 agent——各自的 state（langgraph 存在 checkpointer，native 在 agent 的行程內快取）、各自的虛擬檔案系統。
    createAgent: async (
      threadId: string,
      fork?: ThreadForkSeed,
      requested?: ThreadProfile,
      requestedOwner?: ThreadOwner,
    ) => {
      // **橋接上之前不組對話**：這時 `v2` 的列不推進內核、也不判掉（`LeafTree.awaitingKernel`），
      // 組出來的會靜默少掉它們。
      if (tree.awaitingKernel) {
        throw new Error('組合行程的橋還沒接上，現在不能建對話');
      }
      // **子代理的會話不是 thread**（判準見 core 的 `isSubagentSessionHeader`，分叉不算）。
      // **必須在 `resumeThread` 之前、而且只冷讀 header**（`open(…, 'read')`，不拿租約、不寫檔）：續接會先拿寫租約、再把當掉那一輪的
      // 收尾寫回檔上，放在它之後的話，日誌在被拒絕之前就已經被改了。「找不到」往下走（新 thread）；其他讀不了的
      // （header 壞了、權限）`coldSessionHeader` 自己就拋，這條 thread 建不起來、下一次請求重試——不吞成「不是子代理」放行。
      // 分叉出來的子 threadid 是剛產生的，磁碟上沒有它，兩道都不必問。
      if (sessionStore !== undefined && fork === undefined) {
        const header = await coldSessionHeader(threadId).catch(noteRefusedLog(threadId));
        if (header !== undefined && isSubagentSessionHeader(header)) {
          throw new SubagentSessionError(threadId);
        }
      }
      // **以前寫過就接回來**：碰到一個已存的 session id 就 resume，不另開。續接在讀
      // 之前就拿了寫租約，要到落盤接上之後才歸協調器收；這中間拋錯要先放掉，不然
      // `wire-handler.ts` 說好的「下一次請求重試」會撞上自己上一次留下的租約。
      const resumed =
        sessionStore === undefined || fork !== undefined
          ? undefined
          : await resumeThread(sessionStore, threadId).catch(noteRefusedLog(threadId));
      // **這條 thread 從哪一份日誌長出來**：續接的是磁碟上那一份，分叉的是記憶體裡的 seed。下面從日誌推的每一樣（目錄守衛、
      // 可寫根、沙箱模式、核准政策、模型選擇、對話重播、交付的錨）都讀這一份，所以分叉出來的子 thread 第一次組裝與重啟後續接走同一套規則。
      // 分叉的 header 是給 placer 與守衛看的：根照抄來源（`thread-roots.ts` 那張表的「分叉的子 thread」那一列），`cwd` 也是來源的。
      // 真正落盤的 header 由落盤接線建（下面的 `rootLineage`）。
      const history:
        | { readonly header: StoredSessionHeader; readonly events: readonly SessionEvent[] }
        | undefined =
        fork !== undefined
          ? {
              header: {
                version: SESSION_LOG_FORMAT_VERSION,
                id: threadId,
                createdAt: Date.now(),
                ...(fork.sourceHeader.cwd !== undefined && { cwd: fork.sourceHeader.cwd }),
                ...(fork.sourceHeader.workspaceRoot !== undefined && {
                  workspaceRoot: fork.sourceHeader.workspaceRoot,
                }),
                parentSession: fork.sourceHeader.id,
                isSeeded: true,
              },
              events: fork.seed,
            }
          : resumed;
      // **設定檔綁在 thread 上**：落盤過的照 header，分叉的照來源，只有新的才看這一次是誰開的。
      const sourceHeader = fork !== undefined ? fork.sourceHeader : history?.header;
      const profile: ThreadProfile =
        sourceHeader !== undefined
          ? sourceHeader.profile === 'embed'
            ? 'embed'
            : 'full'
          : (requested ?? 'full');
      // **擁有者也綁在 thread 上**：落盤過的照 header；分叉的不抄來源的，歸分叉的那個帳號（嵌入身分與主機擁有者分叉的沒有擁有者）；
      // 新的記開它的身分：嵌入版的記嵌入身分，獨立頁面的記帳號（主機擁有者開的不記）。設定檔與擁有者的種類對不上的不記。
      const requestedFits =
        requestedOwner !== undefined &&
        (profile === 'embed') === (requestedOwner.kind === undefined)
          ? requestedOwner
          : undefined;
      const createdOwner = sourceHeader === undefined ? requestedFits : undefined;
      const forkedOwner =
        fork !== undefined && requestedFits?.kind === 'account' ? requestedFits : undefined;
      const owner =
        fork !== undefined
          ? forkedOwner
          : history !== undefined
            ? ownerOfHeader(history.header)
            : createdOwner;
      let handedOff = false;
      const release = async (): Promise<void> => {
        if (handedOff) return;
        handedOff = true;
        await resumed?.stored.close();
      };
      // 核准政策：**這裡維持預設的「有人在」**。CLI 與 eval 關掉它是因為那兩個
      // 入口收不了核准決定，而 web 這端真的按得下去（核准迴圈，`serve.test.ts` 的「核准那份清單」
      // 整條走過一遍）。關掉它會把一個做得出來的功能關掉。
      let built: Awaited<ReturnType<NexusAssembly['create']>>;
      let threadList: Awaited<ReturnType<typeof threadPluginList.read>>;
      // 組裝失敗時 catch 要用這一份清單換算掉了的列（`threadList` 在 catch 裡還沒有保證已賦值）。
      let assembledFrom: typeof threadList | undefined;
      try {
        // 冷讀與續接之間檔案被換掉的窄縫：接回來的那份再核一次。
        // **撞上這道縫時，日誌在被拒絕之前已經被動過**：`resumeThread` 已拿了寫租約、把當掉那一輪的補結寫回檔上；
        // 這一道只保證不往下組裝、不開出一條 thread，並由下面的 catch 放掉租約。要日誌一個位元組都不動只有第一道（冷讀）做得到。
        if (resumed !== undefined && isSubagentSessionHeader(resumed.header)) {
          throw new SubagentSessionError(threadId);
        }
        // 讀不起來、必掛的列掉了：只有這一條建不起來，伺服器照常，下一條再讀一次。
        threadList = await threadPluginList.read();
        assembledFrom = threadList;
        if (history !== undefined) assertSameCwd('serve', threadId, history.header, cwd);
        // **這條 thread 的可寫根只在這裡取一次**：「thread（連同 header）→ 放在哪裡」回來的值**同時**交給組裝點與下面的續接分類，兩邊不會分岔。
        // 新 thread 在這裡配私有根；續接照 header 分類（header 的根是這一次的 `--workspace`、沒記、或在基底底下就照用，其餘拋 `ResumeWorkspaceConflictError`），
        // 順序與理由逐字同 CLI 的 `--resume`：目錄先認，這一道在沙箱那一道之前。
        const placement = await placeThread({
          entry: 'serve',
          threadId,
          resumedHeader: history?.header,
        });
        const threadWorkspaceRoot = placement.root;
        // `--workspace` 退成可寫根的舊 thread 不掃：那裡是部署方的地方。
        if (
          history !== undefined &&
          threadWorkspaceRoot !== undefined &&
          isThreadRootOf(threadRootsBase, threadWorkspaceRoot)
        )
          orphanStaging?.sweep(threadWorkspaceRoot, threadId);
        // 同 CLI 的 `--resume`：模式從日誌來；日誌記著模式就表示上一次有 fence，這一次沒有
        // `--workspace` 的話那道 fence 不在路徑上，接回來的 `read-only` 會靜靜蒸發。
        const resumedSandbox =
          history === undefined ? undefined : recordedSandboxMode(history.events);
        if (resumedSandbox !== undefined && invocation.workspace === undefined) {
          throw new Error(
            `thread "${threadId}" 接不回來：上一次跑在 --workspace 底下（日誌記著沙箱模式 ` +
              `${resumedSandbox}），這台 server 沒給 --workspace，那道 fence 不在路徑上，` +
              `接回來的模式一個位元組都影響不到。`,
          );
        }
        // 核准政策同樣從日誌來，續接就給滿（日誌沒記的照 `ask`，見 `approvalPolicyOnResume`）。
        const resumedApprovalPolicy =
          history === undefined ? undefined : approvalPolicyOnResume(history.events);
        const effective = {
          ...invocation,
          ...(resumedSandbox !== undefined && { sandbox: resumedSandbox }),
          ...(resumedApprovalPolicy !== undefined && { approvalPolicy: resumedApprovalPolicy }),
        };
        // 子代理選模型的政策：沒有歷史的新會話從設定取樣一次，有歷史的只讀日誌那一份。
        const modelSelectionPolicy = modelSelectionPolicyFor({
          resumedEvents: history?.events,
          setting: modelSelection,
        });
        // 分叉來的（第一次組裝或重啟後續接都一樣）：前綴裡的預覽指著祖先目錄裡的檔，讀取沿祖先找（`fork-stash.ts`）。
        const inheritedStash =
          sessionStore !== undefined && history?.header.isSeeded === true
            ? {
                names: inheritedStashNames(history.events),
                sessions: (
                  await forkAncestors(
                    history.header,
                    withDeletedFallback(
                      coldSessionHeader,
                      join(deletedStoreRoot, projectKey(cwd)),
                      (directory) => openJsonlSessionStore({ directory }),
                    ),
                    warn,
                  )
                ).map((ancestor) => `${sessionStore.directory}\0${ancestor}`),
              }
            : undefined;
        built = await assembly.create(
          {
            ...effective,
            // 這條 thread 的可寫根：入口**明著交**，連 `undefined`（沒有圍堵）也交——鍵在就不退回 `--workspace`。
            workspaceRoot: threadWorkspaceRoot,
            // 有私有可寫根時，`--workspace` 退成唯讀共用區；舊 thread、沒有圍堵不給。
            ...(placement.sharedRoot !== undefined && {
              sharedWorkspaceRoot: placement.sharedRoot,
            }),
            // 舊 thread 的可寫根就是新 thread 讀的共用區。
            ...(placement.rootIsShared === true && { rootIsShared: true }),
            // 插話：只有 serve 有，見 `createCliAgent` 那一格。
            stepInbox: true,
            ...(modelSelectionPolicy !== undefined && { modelSelectionPolicy }),
            // 背景續行：只有 serve 有可以叫醒的一輪，見 `createCliAgent` 那一格。
            ...(profile === 'embed' && {
              profile,
              hostTools: {
                exempt: hostToolsConfig.approval.exempt,
                timeoutMs: hostToolsConfig.timeoutMs,
              },
            }),
            ...(profile === 'full' &&
              backgroundSubagents.backgroundMode === 'continuable' && {
                backgroundSubagents: {
                  maxActive: backgroundSubagents.maxActiveSubagents,
                  // 重啟之前派出的背景子代理，收到話才接回來；落盤關掉就沒有東西可接。
                  ...(sessionStore !== undefined && { cold: createColdChildStore(sessionStore) }),
                },
              }),
            liveModel,
            ...(requestGate !== undefined && { requestGate }),
            credentials,
            threadTitle,
            threadTitleLlm,
            turnLabels,
            optionalEntries: threadList.optionalEntries,
            configuredMcp: configuredMcpServers(threadList.loaded.entries),
            // 附件：模型讀上傳檔案的唯讀路由；儲存是這台 server 一份，每條 thread 的 agent 各掛一條路由。
            attachments: attachmentStore,
            // 會話鑰匙：這台 server 的專案日誌目錄加 thread id——重開之後同一條 thread 回到同一個目錄
            // （`resumeThread` 用的也是這兩個）。沒有會話日誌就不能續接，暫存維持記憶體。
            ...(sessionStore !== undefined && {
              toolResultStash: {
                rootDir: stashRoot,
                session: `${sessionStore.directory}\0${threadId}`,
                warn,
                ...(inheritedStash !== undefined && { inherited: inheritedStash }),
              },
              ...(spillPolicy.maxInlineTokens !== undefined && {
                spillPolicy: { maxInlineTokens: spillPolicy.maxInlineTokens },
              }),
            }),
          },
          {
            plugins: threadList.plugins,
            // 帳是這台 server 的，不是這條 thread 的：第二條 thread 的第一次借第一條的。
            session: {
              tokenAnchorBook,
              mcpPool,
              ...(approvalJudge !== undefined && { approvalJudge }),
              ...(threadHostBridge !== undefined && { hostBridge: threadHostBridge }),
              historyShadow,
              // 分叉的與續接一條分叉出來的都有；子代理的 thread 上面已經擋掉。
              ...(history?.header.parentSession !== undefined && {
                parentSession: history.header.parentSession,
              }),
            },
          },
        );
      } catch (error) {
        // 這一條組裝時必掛的列掉了：這條 thread 建不起來之前，先把那一筆記進紀錄（等鎖上限 2 秒）。
        if (error instanceof AssemblyDropError && assembledFrom !== undefined) {
          // 「新掉」同重讀那一支的判斷：上一次組裝或重讀還掛著、這一次掉了。
          const drops = assemblyDropsOf(assembledFrom.loaded, error.dropped);
          const fresh = await threadPluginList.noteAssemblyFailure(assembledFrom, drops);
          failureRecorder.note(failedRowsOf(drops, fresh), 'thread-assembly');
          await failureRecorder.flush();
        }
        await release().catch(() => {});
        throw error;
      }
      const newlyDropped = threadPluginList.noteDropped(threadList, built.dropped);
      failureRecorder.note(
        failedRowsOf(assemblyDropsOf(threadList.loaded, built.dropped), newlyDropped),
        'thread-assembly',
      );
      // **啟動時沒掉、這一條組裝時才掉的列**（例如跟這條 thread 的工作區有關的 `apply`）：同一套規則，
      // 只作用在這一條——可少掛的在這條 thread 裡不掛、伺服器日誌記一筆；不能少掛的已經在上面讓這條 thread 建不起來。
      for (const drop of assemblyDropsOf(threadList.loaded, built.dropped)) {
        warn(`[組裝] thread "${threadId}" 這一條沒掛上：${describeDrop(drop)}`);
      }
      // 外掛交出的警告同理逐條記（例如 MCP 連不上）：連線池在背景重試，還沒連上的期間每條組裝都記一行，連上之後組的就不記。
      for (const line of describeWarnings(threadList.loaded, built.warnings)) {
        warn(`[組裝] thread "${threadId}" 警告：${line}`);
      }
      // 續接時日誌記的檔案政策比權限表裡每一組都寬，接上日誌時會被收回預設組：伺服器日誌留一行，部署方看得出為什麼這條對話的權限變了。
      if (built.permissionNarrowed !== undefined) {
        warn(
          `[權限] thread "${threadId}" ${describePermissionNarrowing(built.permissionNarrowed)}`,
        );
      }
      // 冷復活的背景子代理叫醒時，委派快照比權限表裡每一組都寬就收回預設組：叫醒發生在組裝之後，所以是訂閱；每個子代理一個行程只留一行。
      built.onDelegationNarrowed((event) => {
        // 權限被收回：一律 warn（與上面 thread 層的 `[權限]` 同一條規則），門檻調到 warn 的共用主機看得到。
        warn(`[權限] thread "${threadId}" ${describeDelegationNarrowing(event)}`);
      });
      // 組裝之後這條 thread 的外掛執行期交出的話（例如 MCP 掉線重連的進度）同樣逐條記；組裝收掉時註冊表一起沒了。
      built.onWarning((warning) => {
        for (const line of describeWarnings(threadList.loaded, [warning])) {
          warn(`[外掛] thread "${threadId}"：${line}`);
        }
      });
      // **對話從日誌推回模型**，同 CLI 的 `--resume`，在這條 thread 的第一輪之前。灌不進去就讓它
      // 起不來（理由見 `conversation-restore.ts`）：剛建好的 agent 與續接那把租約都要收掉，下一次請求才重試得了。
      if (history !== undefined) {
        try {
          const replay = await restoreConversation(built.agent, threadId, history.events);
          log(
            fork !== undefined
              ? `[會話日誌] thread "${threadId}" 從 "${fork.sourceHeader.id}" 分叉出來：${formatConversationRestore(replay, built.historySource)}`
              : `[會話日誌] thread "${threadId}" 接回來了：${formatConversationRestore(replay, built.historySource)}`,
          );
        } catch (error) {
          await built.dispose().catch(() => {});
          await release().catch(() => {});
          throw error;
        }
      }
      // **組裝與續接都成功了才綁**：這條 thread 握著的那一份宣告，進「活著的設定版本」那張表。只綁 root thread id，
      // 子代理沿用這一份清單。放掉只動記憶體（下面 `dispose`）：關機時整批拆掉，不各自寫一次快照。
      const releaseLiveVersions = await threadPluginList.bindThread(
        threadId,
        threadList,
        built.dropped,
      );
      const {
        agent,
        commands,
        projections,
        dispose,
        attachSessions,
        feedback,
        workspaceChanges,
        permissionPresets,
        subagentKinds,
        delegationTool,
        modelSelection: threadModelSelection,
        goals,
        workspaceRoot,
        attachTitle,
        attachTurnLabels,
        stepInbox,
        spillStore,
        hostTools,
      } = built;
      return {
        agent,
        stepInbox,
        // 外溢存檔服務：引用別的會話被截斷時全文存這裡。沒開會話日誌就沒有暫存，缺席。
        ...(spillStore !== undefined && { spillStore }),
        // 宿主頁工具的插槽：只有嵌入版有，pump 開一輪時寫進那一輪的宣告。
        ...(hostTools !== undefined && { hostTools }),
        // 斜線命令的註冊點：web 那端打得到 `/plan` 全靠它；發派面本身在
        // `wire-handler.ts` 的 `threadFor`，一條 thread 一個執行器。
        commands,
        // 插件投影：pump 即時折、歷史路由折同一份清單。
        projections,
        // 評分與評語：沒掛 plugin 的組裝就缺席，那時三個回饋 method 回 `not_supported`。
        ...(feedback !== undefined && { feedback }),
        // 每一輪的改動摘要：沒給 `--workspace` 就缺席，兩條 `changes` 路由一律 404。
        ...(workspaceChanges !== undefined && { workspaceChanges }),
        // 權限組合的目錄：沒圍堵就缺席，`permission.catalog` 回 `not_supported`。
        ...(permissionPresets !== undefined && { permissionPresets }),
        // 可點名的子代理：`subagent.list` 與 `run.start` 的 `mention` 驗證讀這一份。嵌入版沒有，缺席。
        ...(subagentKinds !== undefined && { subagentKinds }),
        // 點名提示照 root 手上的委派工具組字。
        ...(delegationTool !== undefined && { delegationTool }),
        profile,
        ...(owner !== undefined && { owner }),
        // `/名字` 叫得出的技能：來源、backend 與「有沒有磁碟根」都讀這條 thread 的 fs 把手，在 `skill.list` 打進來的當下。
        skillCatalog: createSkillCatalog({
          fs: () => tree.threadSessions.fsForThread(threadId),
          warn: (message) => warn(`[技能] thread "${threadId}" ${message}`),
        }),
        // 每會話模型選擇：沒帶 `--live` 就缺席，`model.catalog`／`model.select` 回 `not_supported`。
        ...(threadModelSelection !== undefined && { modelSelection: threadModelSelection }),
        // 交付讀檔方法的錨：沒給 `--workspace` 就缺席，兩支方法一律 no-anchor。
        // **這個值由 `createCliAgent` 算、從這裡原樣轉交**，呼叫端不另算 `resolve(cwd, ...)`。
        ...(workspaceRoot !== undefined && { workspaceRoot }),
        // 續接線**以下**那些交付的錨：**來自磁碟上那份 header，不是這一次的
        // `--workspace`**。沒續接、或那份 header 沒記那一格（13 以前的日誌都沒有，而且續接
        // 不回填）就整個不給，那時線以下的每一顆一律 404——判準是那一格在不在，不是
        // `header.version`，理由見 `wire-handler.ts` 的 `locateAt`。
        ...(history?.header.workspaceRoot !== undefined && {
          resumedWorkspaceRoot: history.header.workspaceRoot,
        }),
        // 落盤沒接上就被收掉（建 thread 途中失敗）的話，續接那個把手還在這裡，要自己放。
        dispose: async () => {
          releaseLiveVersions();
          // 放不掉不該擋住收 agent——它底下可能有子行程。
          await release().catch(() => {});
          await dispose();
        },
        ...(history !== undefined && { rootSeed: history.events }),
        attachSessions,
        // LLM 標題：沒帶 `--live` 或那一列關掉就缺席，只剩退回標題。
        ...(attachTitle !== undefined && { attachTitle }),
        // 每輪標籤：沒帶 `--live` 或那一列關掉（出廠）就缺席。
        ...(attachTurnLabels !== undefined && {
          attachTurnLabels: liveTurnLabels.wrap(attachTurnLabels),
        }),
        // **落盤的答案不在 `createCliAgent` 的回傳值裡**，它來自呼叫方式而不是 plugin
        // 清單，所以在這個閉包裡接（見 `wire-handler.ts` 的 `attachPersistence`）。
        // **旗標決定給不給，不是給一個關著的**：`goalDriver` 缺席就是「這條 thread 不
        // 自己排輪次」，同 `attachPersistence` 用缺席表達「沒開落盤」的規矩。
        // 人改目標的把手（`goal.pause`）：**不看 `--no-goal-driver`**，暫停是 goal 服務自己的事，不經排程器。
        ...(goals !== undefined && {
          goalControl: (log: () => SessionLog) => {
            const port = goalDriverPort(
              goals,
              log,
              () => Promise.resolve(),
              () => undefined,
            );
            return { goal: port.goal, pause: port.pause };
          },
        }),
        ...(invocation.goalDriver
          ? {
              // **`goals` 是這一條 thread 自己那一次組裝的**：`createCliAgent` 每條
              // thread 各跑一次，所以兩條 thread 的目標分得開。
              // 轉進 `waitForChildren` 的那一層是具名的 `serveGoalDriver`，有自己的測試。
              goalDriver: serveGoalDriver(goals, warn, goalRoundCap),
            }
          : {}),
        // 落盤關掉就不給：日誌只在註冊表的記憶體裡，同 CLI 那一支。
        ...(sessionStore === undefined
          ? {}
          : {
              attachPersistence: (sessions: SessionRegistry) => {
                const persistence = attachSessionPersistence(sessions, sessionStore, {
                  cwd,
                  // 這條 thread 實際掛的那一份清單，不是啟動那一份。
                  ...(headerMetadataOf !== undefined && {
                    buildMetadata: headerMetadataOf(threadList.loaded.entries),
                  }),
                  // 模型型錄 id 只進 root；假模型不是型錄裡的一筆，不寫。
                  ...(invocation.live && { rootModelEntryId: liveModel.modelId }),
                  // 批次窗口：起動期解出來的那一份（`runServe` 頂上那一行），一台伺服器一個節奏。
                  // 組合模式的窗口在組合行程那一側，這裡一有事件就送。
                  windowMs: sessionLogLink === undefined ? persistenceWindow.windowMs : 0,
                  // 錨：同 CLI，取的是這一次組裝真的用的那一個（上面從 `built`
                  // destructure 出來的）。沒給 `--workspace` 就不寫那一格。
                  ...(workspaceRoot !== undefined && { workspaceRoot }),
                  // 續接：root 那一份往原檔續寫，只寫還沒存的後綴（第一筆就是 `session/end-seed`）。
                  ...(resumed !== undefined && {
                    resumedRoot: {
                      stored: resumed.stored,
                      storedCount: SessionLogOffset(resumed.events.length),
                      // 讀回來的 header 交給 `rootHeader()`：搜尋拿它跟盤上那份比。
                      header: resumed.header,
                    },
                  }),
                  // 分叉：新建的 header 標來源與 `isSeeded`。seed 不另外寫：協調器沒有已存筆數，第一次 flush 把整份寫出去。
                  ...(fork !== undefined && {
                    rootLineage: {
                      parentSession: fork.sourceHeader.id,
                      isSeeded: true,
                      ...(fork.eventsBeforeV58 !== undefined && {
                        eventsBeforeV58: fork.eventsBeforeV58,
                      }),
                    },
                  }),
                  ...(profile === 'embed' && { rootProfile: profile }),
                  ...((createdOwner ?? forkedOwner) !== undefined && {
                    rootOwner: headerFieldsOf((createdOwner ?? forkedOwner)!),
                  }),
                  // CLI 那條走 `Printer` 是為了前綴分得出誰在講話；這裡沒有那個問題，
                  // 伺服器日誌本來就沒有跟誰搶終端機。
                  warn: (message) => {
                    warn(`[會話日誌] ${message}`);
                  },
                });
                // **協調器真的接上之後**，續接那個把手才歸它收（它的 `dispose` 會關）。先設的話，這一步
                // 拋錯時旗標已經說「交出去了」，`release()` 變成 no-op，租約留到行程結束。
                handedOff = true;
                return persistence;
              },
            }),
      };
    },
  });
  wireHandlerRef.current = handler;

  const opsEndpoints = createOpsEndpoints({
    trustedHosts: invocation.trustedHosts,
    ...(invocation.host !== undefined && { bindHost: invocation.host }),
    ...(invocation.tls !== undefined && { scheme: 'https:' as const }),
    isClosing: () => closing || handler.isClosing(),
    probes: opsConfig.probes.enabled,
    storage: storageProbe,
    ...(opsMetrics !== undefined &&
      metricsToken !== undefined && {
        metrics: {
          token: metricsToken,
          render: async () => {
            await storageProbe.refresh();
            return opsMetrics.render();
          },
        },
      }),
  });

  const proxySocket = listening.kind === 'front' ? invocation.unixSocket?.path : undefined;
  let server: WireServer;
  // 收這一支、不是 `handler`：前台包過的 `close` 才會收它登記的嵌入下行並記 `closed`，包過的 `stopAdmission` 才擋得到轉送。
  let servedHandler: Pick<IdleSweepingWireHandler, 'close' | 'stopAdmission'> = handler;
  try {
    if (options.composition !== undefined) {
      if (!(tree instanceof LeafTree)) {
        throw new Error('serve 的根不是葉子的根，接不上組合行程');
      }
      await options.composition.beforeListen({ tree, warn });
    }
    // 稽核檔在 try 裡打開：後面任何一步失敗，下面的收尾都關得到它。
    if (listening.kind === 'front') {
      accountAudit = await openAccountAudit(join(resolveHarnessHome(env), ACCOUNT_AUDIT_FILE));
      accountRoutes = createAccountRoutes({
        store: listening.accounts.store,
        sessions: listening.accounts.sessions,
        audit: accountAudit,
        limiter: new LoginRateLimit(
          accountSession.loginAttemptsPerWindow,
          accountSession.loginWindowSeconds,
        ),
        trustedHosts: invocation.trustedHosts,
        ...(invocation.host !== undefined && { bindHost: invocation.host }),
        ...(invocation.tls !== undefined && { scheme: 'https:' as const }),
        warn,
      });
    }
    if (embedIdentityTable !== undefined && embedCookies !== undefined) {
      embedAudit = await openEmbedAudit(join(resolveHarnessHome(env), EMBED_AUDIT_FILE), {
        onError: (error) => warn(`[嵌入換票] 稽核紀錄寫不進去：${String(error)}`),
      });
      const identity = embedIdentityTable;
      const tickets = new EmbedTicketStore(embedLoginConfig.ticketTtlSeconds * 1000);
      embedRoutes = {
        login: createEmbedLogin({
          embedders,
          identity,
          tickets,
          audit: embedAudit,
          trustedHosts: invocation.trustedHosts,
          ...(invocation.host !== undefined && { bindHost: invocation.host }),
          ...(invocation.tls !== undefined && { scheme: 'https:' as const }),
          warn,
        }),
        session: createEmbedSession({
          tickets,
          cookies: embedCookies,
          identity,
          audit: embedAudit,
          trustedHosts: invocation.trustedHosts,
          ...(invocation.host !== undefined && { bindHost: invocation.host }),
          ...(invocation.tls !== undefined && { scheme: 'https:' as const }),
          warn,
          ...(sessionStore !== undefined && {
            latestThread: (owner: EmbedThreadOwner) =>
              latestThreadOfLogin(sessionStore, cwd, owner),
          }),
        }),
      };
    }
    if (proxySocket !== undefined) await clearStaleSocket(proxySocket);
    const served =
      options.front === undefined
        ? handler
        : createFrontWireHandler({
            local: handler,
            ...options.front,
            usesSharedRoot: createSharedRootLookup(coldSessionHeader, sharedWorkspaceRoot, warn),
            // 轉送拿到回應時對話行程已經寫完（改名、分叉）：列表下一次重讀那一條。
            onForwarded: (threadId) => {
              options.front?.plugins.touched(threadId);
              threadIndex?.touch(threadId);
            },
            auth,
            ...(embedStreamGuard !== undefined && { embedStreams: embedStreamGuard }),
            warn,
          });
    servedHandler = served;
    // 每輪標籤的管理路由（#3950）：跟帳號管理一樣只在有帳號的前台，寫日誌交給 `served.turnLabels`（per-thread 時轉給對話行程）。
    let turnLabelRoutes: TurnLabelRoutes | undefined;
    let mcpAdminRoutes: McpAdminRoutes | undefined;
    let conversationSearchRoutes: ConversationSearchRoutes | undefined;
    let labelBackfillRoutes: LabelBackfillRoutes | undefined;
    const labelsTurns = invocation.live && startupEntryMounted(plugins, turnLabelLlmPlugin);
    if (listening.kind === 'front' && accountAudit !== undefined) {
      turnLabelRoutes = createTurnLabelRoutes({
        authenticate: (headers) => listening.accounts.sessions.authenticate(headers),
        topics: createTurnTopicStore(resolveHarnessHome(env)),
        writer: served.turnLabels,
        access: (threadId) => served.threadAccess(threadId),
        roleOf: (accountId) => listening.accounts.store.get(accountId)?.role,
        audit: accountAudit,
        ...wireTrustOptions(invocation),
        warn,
      });
      if (turnStats !== undefined) {
        const { store } = listening.accounts;
        conversationSearchRoutes = createConversationSearchRoutes({
          authenticate: (headers) => listening.accounts.sessions.authenticate(headers),
          stats: turnStats,
          timeZone: statsTimeZone,
          ...(localSessionStore !== undefined && {
            open: createConversationLogReader({
              live: localSessionStore,
              deleted: openJsonlSessionStore({
                directory: join(deletedStoreRoot, projectKey(cwd)),
                logBudget: sessionLogBudget,
              }),
              cwd,
            }),
          }),
          topics: turnTopics,
          labeling: labelsTurns,
          running: () => statsThreads.running(),
          accounts: () => store.summaries(),
          roleOf: (accountId) => store.get(accountId)?.role,
          audit: accountAudit,
          title: threadTitle,
          toolText: toolTextLimits,
          ...wireTrustOptions(invocation),
          warn,
        });
      }
      // 補貼：標籤功能關著也開，上一次沒做完的才看得到、停得掉。交件匣只有真的會貼標的前台收，命令列看它的心跳判斷有沒有人在收。
      if (turnStats !== undefined && threadDeletions !== undefined) {
        labelBackfill = await openLabelBackfill({
          home: resolveHarnessHome(env),
          enabled: labelsTurns,
          stats: turnStats,
          writer: served.turnLabels,
          fate: (threadId) =>
            threadFate(
              threadId,
              (id) => threadDeletions.hiddenReason(projectKey(cwd), id),
              (id) => served.threadAccess(id),
            ),
          audit: accountAudit,
          warn,
        });
        labelBackfillRoutes = createLabelBackfillRoutes({
          authenticate: (headers) => listening.accounts.sessions.authenticate(headers),
          backfill: labelBackfill,
          timeZone: statsTimeZone,
          ...wireTrustOptions(invocation),
        });
        if (labelsTurns) {
          stopBackfillSpool = await startBackfillSpool({
            home: resolveHarnessHome(env),
            backfill: labelBackfill,
            timeZone: statsTimeZone,
            audit: accountAudit,
            warn,
          });
        }
      }
      mcpAdminHost = frontMcpAdminHost(
        front,
        join(resolveHarnessHome(env), SUPERVISOR_RUN_DIR, HOST_SOCKET_FILE),
      );
      mcpAdminRoutes = createMcpAdminRoutes({
        authenticate: (headers, authOptions) =>
          listening.accounts.sessions.authenticate(headers, authOptions),
        host: mcpAdminHost,
        servers: () => mcpServerNames(loaded),
        audit: accountAudit,
        ...wireTrustOptions(invocation),
        warn,
      });
    }
    const started = await startWireServer({
      ...(listening.kind === 'front'
        ? {
            handler: routeBySurface(
              served,
              createWebStaticHandler({
                distRoot: webDist,
                isSignedIn: (headers) =>
                  listening.accounts.sessions.authenticate(headers) !== undefined,
              }),
              opsEndpoints,
              embedRoutes,
              accountRoutes,
              turnLabelRoutes,
              mcpAdminRoutes,
              conversationSearchRoutes,
              labelBackfillRoutes,
            ),
            mux: served,
            ...(proxySocket === undefined
              ? {
                  port: invocation.port,
                  ...(invocation.host !== undefined && { host: invocation.host }),
                  ...(invocation.tls !== undefined && {
                    tls: {
                      certFile: resolve(cwd, invocation.tls.certFile),
                      keyFile: resolve(cwd, invocation.tls.keyFile),
                    },
                  }),
                }
              : { socketPath: proxySocket }),
          }
        : { handler, socketPath: listening.mode.socketPath }),
      ...(invocation.compression !== undefined && { compression: invocation.compression }),
      // 一個請求處理失敗（畸形的網址、讀檔錯誤）：記進伺服器日誌、回 400，行程照跑。見 `wire-server.ts`。
      // 方法與 pathname 一起記：管理者才對得回是哪一個請求；pathname 不含 query，權杖不進日誌。
      warn: (error, request) => {
        warn(`[請求] ${request.method} ${request.path} 處理失敗，回 400：${error.message}`);
      },
      // **另開一個選項，不借上面的 `warn`**：那一個會把每則訊息包成「處理失敗，回 400」。
      heartbeatIntervalMs: downlink.heartbeatIntervalMs,
      muxCompression: downlink.webSocketCompression,
      warnDisconnect: warn,
      // 請求計數：回完每個請求算一次，面按路徑分（跟路由同一份判斷）。
      ...(opsMetrics !== undefined && {
        onResponse: ({ path, status }: { path: string; status: number }) =>
          opsMetrics.recordRequest(surfaceOf(path), status),
      }),
    });
    if (proxySocket !== undefined) {
      try {
        await openSocketToProxy(proxySocket);
      } catch (error) {
        await started.close();
        throw error;
      }
    }
    server = started;
    turnStats?.start();
    if (listening.kind === 'front') {
      const { sessions } = listening.accounts;
      sessions.onRevoked((loginId) => {
        started.closeDownlinks((headers) => sessions.loginIdOf(headers) === loginId);
      });
    }
  } catch (error) {
    // 啟動失敗的收尾：先保住原本的錯（收尾的錯記進伺服器日誌，不蓋掉它），`threadSearch` 照樣收。
    try {
      await handler.close();
    } catch (closeError: unknown) {
      fail(`[啟動失敗] 收尾也出錯：${errorChain(closeError)}`);
    }
    // 等已接受的搜尋靜止才關；它不 reject，蓋不掉原本的錯。
    await threadSearch?.close();
    await threadIndex?.close();
    await turnStats?.close();
    await stopBackfillSpool?.();
    await labelBackfill?.close();
    mcpAdminHost?.close();
    try {
      await embedAudit?.close();
      await accountAudit?.close();
    } catch (closeError: unknown) {
      fail(`[啟動失敗] 收尾也出錯：${errorChain(closeError)}`);
    }
    throw error;
  }

  log(
    listening.kind === 'front'
      ? `nexus-agent 在 ${invocation.publicUrl ?? `${server.url}/`}`
      : `nexus-agent 對話行程在 ${listening.mode.socketPath}`,
  );
  if (listening.kind === 'front' && listening.accounts.store.size === 0) {
    log(
      '還沒有任何帳號，登入不了：先用命令列建一個（`account add`，見 docs/operations/accounts.md〈建第一個帳號〉）。',
    );
  }
  // **起動披露只由前台印**：對話行程是同一台主機、同一份設定起的，每個行程各印一份只是把同樣的話重複 N 次。
  // 對話行程只講它在哪個 socket（上面那一行）。
  const disclose = options.conversation === undefined ? log : (_line: string): void => {};
  // 印的是這一次真的用的那一個，不是預設值。
  disclose(`模型：${invocation.live ? liveModel.modelId : '假模型（ScriptedChatModel）'}`);
  const titleWarning =
    invocation.live && startupEntryMounted(plugins, threadTitleLlmPlugin)
      ? titleReasoningWarning(liveModel, threadTitleLlm)
      : undefined;
  if (titleWarning !== undefined) disclose(titleWarning);
  disclose(
    `plugin：${
      plugins
        .filter((entry) => !droppedEntries.has(entry))
        .map((entry) => entry.plugin.name)
        .join('、') || '（空）'
    }`,
  );
  disclose(
    existsSync(join(webDist, 'index.html'))
      ? `網頁：${webDist}`
      : `網頁：${webDist}（還沒 build——先跑 pnpm build，不然開網址只會看到 404）`,
  );
  // grep 用的是產物內附的 ripgrep：講出是哪一支。缺了壞了不讓啟動失敗，
  // 但每一次 grep 都會以 SEARCH_FAILED 失敗、沒有退路——管理者要在啟動這一行就看得到，不必等模型第一次搜尋。
  disclose(formatRipgrepDisclosure(await ripgrepStatus()));
  reportSandboxTo(disclose);
  // 同上：沒有沙箱時 grep、glob 與改動卡的 git 跑不了，別等到模型第一次用它們才知道。
  disclose(await productSandboxStatus());
  const conversationSandbox = formatConversationSandboxStatus(env);
  if (conversationSandbox !== undefined) disclose(conversationSandbox);
  // **披露，不是設定。** 每一條 thread 的對話都會寫上磁碟（預設就寫），寫去哪裡
  // 不該要讀文件才知道；清單把落盤關掉時，講的是「只在記憶體裡」與是哪一列關的。
  disclose(
    sessionStore === undefined ? SESSION_LOG_OFF_DISCLOSURE : `會話日誌：${sessionStore.directory}`,
  );
  // 同一條規矩底下的另一行：**這一輪結束之後還會不會有下一輪**。這台 server 上它是
  // per-thread 的行為，但旗標是整個 process 的，所以講在這裡。
  const hasGoals = plugins.some(
    (entry) =>
      entry.plugin.name === 'goal' && entry.disabled !== true && !droppedEntries.has(entry),
  );
  disclose(formatGoalDriverDisclosure(invocation.goalDriver, goalRoundCap, 'serve', hasGoals));
  // 上限講出來：一律印數字（出廠就有值），管理者從這一行分得出出廠值和自己改過的值。
  const maxThreadsApplies = options.front === undefined;
  if (maxThreadsApplies) {
    disclose(
      `thread 上限：${String(threadCapacity.maxThreads)}（到了拒收新 thread，${
        idleEvictMs === undefined ? '要重啟 serve 才釋放' : '閒置的 thread 被撤掉才釋放名額'
      }）`,
    );
  }
  // 轉碼併發講出來：讀的是附件儲存手上那一份限流器，不是設定值。
  disclose(`圖片轉碼併發：${String(attachmentStore.compression.concurrency)} 張（超過的排隊）`);
  // 一輪的時鐘講出來：出廠就有值，關掉那一列是管理者明著拿掉的，兩種都印。
  disclose(
    turnClock === undefined
      ? '一輪的時鐘：不限（turn-timeout 那一列關掉了）'
      : `一輪的時鐘：${String(turnClock.timeoutMs)} 毫秒（主對話與背景子代理的每一輪各自起算，到點照停止鍵的路中止）`,
  );
  // 探針與指標講出來：不印 token 本身，只印在哪個檔。
  disclose(
    `探針：${opsConfig.probes.enabled ? '/livez、/readyz（免登入、只回狀態字）' : '關'}；指標：${
      metricsToken === undefined
        ? '關'
        : `開 /metrics（要 Authorization: Bearer，token 在 ${opsConfig.metrics.tokenFile ?? metricsTokenFile}）`
    }`,
  );
  // 嵌入換票講出來：不印憑證本身，只印在哪個檔。
  if (options.conversation === undefined) {
    disclose(
      embedCredentialFiles.length === 0
        ? '嵌入換票：關（embed-login 沒有嵌入方）'
        : `嵌入換票：開 POST ${EMBED_EXCHANGE_PATH}（嵌入方 ${embedCredentialFiles
            .map(({ id, file }) => `${id}，憑證在 ${file}`)
            .join(
              '；',
            )}；稽核記在 ${join(resolveHarnessHome(env), EMBED_AUDIT_FILE)}）；兌換 POST ${EMBED_SESSION_PATH}，嵌入 cookie ${String(
            embedLoginConfig.cookieMaxAgeSeconds,
          )} 秒；身分對應表 ${embedIdentitiesFile}（${String(embedIdentityTable?.size ?? 0)} 筆）`,
    );
  }
  // 模型請求並行上限講出來：不設就印「不限」。沒連真實供應商（假模型）時閘不會被用到，也照實講出設定值。
  disclose(
    liveModel.maxConcurrentRequests === undefined
      ? '模型請求並行上限：不限'
      : `模型請求並行上限：${String(liveModel.maxConcurrentRequests)}（整台 serve 共用；名額滿了排隊，等超過 ${String(liveModel.maxWaitMs)} 毫秒以 LOCAL_CAPACITY 失敗、不重試）`,
  );
  // 閒置逐出講出來：一律印一行，三種之一。設成 0 先講——那是管理者明著關的，有沒有落盤都一樣不逐出。
  // 沒落盤那一句是中性的：出廠就有 T，沒落盤的部署每次啟動都會印它，不是管理者設錯了什麼。
  disclose(
    threadCapacity.idleEvictAfterMs === 0
      ? 'thread 閒置逐出：idleEvictAfterMs 是 0，不逐出'
      : idleEvictMs === undefined
        ? 'thread 閒置逐出：沒有落盤，不逐出（會話日誌只在記憶體裡，撤掉的 thread 回不來）'
        : `thread 閒置逐出：閒置 ${String(idleEvictMs)} 毫秒後撤出記憶體（日誌在磁碟上，再開這條 thread 會照重啟後的路徑重組）`,
  );
  for (const line of formatTracingDisclosure(readTracingDisclosure(env))) {
    disclose(line);
  }
  // **遙測披露印在啟動時**，同 CLI 緊接在追蹤那一行後面、分兩行講（理由見 `telemetry-disclosure.ts`）。
  // 上面那一次試組之後答案就在了，管理的人起 serve 的那一刻就看得到，不必等第一個人開對話。
  for (const line of formatTelemetryDisclosure(telemetrySharing)) disclose(line);
  // 主機沒有 spawner 就直接起，起動講一次：這台主機上 serve 被硬殺時，不理 stdin 的 MCP 會留下來。
  const guardNotice = mcpGuardNotice();
  if (guardNotice !== undefined && options.conversation === undefined) warn(guardNotice);
  // 會話日誌的位元組額度講出來：自動算的最晚在這裡算；起動披露之前沒有請求讀過日誌的話，「現在的 RSS」就是
  // serve 起動完的底。
  // 沒落盤就沒有日誌要讀，不印。
  if (sessionStore !== undefined) {
    const { limitBytes } = sessionLogBudget;
    disclose(
      limitBytes === Number.POSITIVE_INFINITY
        ? '會話日誌額度：不限（thread-capacity 的 sessionLogBudgetMiB 是 0；大日誌可能把整個行程撐死）'
        : `會話日誌額度：${(limitBytes / 1024 / 1024).toFixed(1)} MiB（同時開著與正在讀的會話日誌合計，超過的在讀之前拒收；${
            configuredLogBudgetMiB === undefined || options.sessionLogBudget !== undefined
              ? '照容器記憶體上限與 --max-old-space-size 自動算'
              : 'thread-capacity 的 sessionLogBudgetMiB 設的'
          }）`,
    );
  }
  // 已儲存 vs 執行中的對照：寫成功才講，寫不進去的警告已經在上面記過。
  if (startupSnapshotWritten) log(describeSnapshot(startupSnapshot, pluginSnapshotPath(env)));

  const reportMcp = async (hostBridge: HostBridge): Promise<readonly string[]> => {
    const probe = await assembly.create(trialInvocation, {
      plugins: mcpProbePlugins(loaded, plugins, trialDropped),
      session: { mcpPool, hostBridge },
    });
    try {
      return mcpReportLines(loaded, probe, compositionMode);
    } finally {
      await probe.dispose();
    }
  };
  const mcpReportOptions = (from: NonNullable<typeof front>) => ({
    token: from.supervisor.hostToken,
    hostSocket: join(resolveHarnessHome(env), SUPERVISOR_RUN_DIR, HOST_SOCKET_FILE),
    warn,
    probe: reportMcp,
  });
  const mcpHostReport =
    front === undefined
      ? undefined
      : compositionMode
        ? startCompositionMcpReport(mcpReportOptions(front))
        : startMcpHostReport(mcpReportOptions(front));

  // 記憶體量具：放在所有起動披露之後，讓第一行讀數是 serve 全部起來之後的樣子。關著（預設）就一個字都不印、不建計時器。
  const pressureShape = pressureServeShape(
    { threadCount: () => handler.threadCount(), maxThreads: threadCapacity.maxThreads },
    front?.supervisor,
    options.conversation !== undefined,
  );
  const memoryGauge =
    memoryGaugeConfig.reportIntervalMs === 0
      ? undefined
      : startMemoryGauge({
          intervalMs: memoryGaugeConfig.reportIntervalMs,
          log,
          warn,
          ...(options.memoryGaugeDeps === undefined ? {} : { deps: options.memoryGaugeDeps }),
          // 用量警告（保險絲第 0 級）：跟著取樣開關走，取樣關著這一整段不建。
          onReading: createMemoryPressureWatch({
            thresholdPercent: memoryGaugeConfig.warnAtPercent,
            ...pressureShape,
          }).observe,
        });

  // **每一步各自接住，全部跑完才拋**：`servedHandler.close()` 會拒絕（thread 收尾失敗），
  // 不能讓它擋住 `threadSearch` 與 `failureRecorder.flush()`。錯誤交給 `serveMain` 印。
  const attemptInto =
    (failures: unknown[]) =>
    async (run: () => void | Promise<void>): Promise<void> => {
      try {
        await run();
      } catch (error: unknown) {
        failures.push(error);
      }
    };
  let listenerShut: Promise<readonly unknown[]> | undefined;
  const shutListener = (drain: boolean): Promise<readonly unknown[]> =>
    (listenerShut ??= (async () => {
      // `/readyz` 在 server 關掉之前就回 503：監管程式看到 closing 就別再送新請求。
      closing = true;
      // 會開新一輪的命令從這一刻起回 `server_closing`：立旗與時間窗之間不留縫，窗裡才不會再收新的一輪、在窗末被切斷。
      // 致命例外的收尾（`drain: false`）一樣先停准入。per-thread 的前台停的是包起來的那一支：轉送之前就擋。
      servedHandler.stopAdmission();
      // **時間窗**：立旗之後 listener 要再照常在聽一小段，探針才抓得到 503。`server.close()` 一開頭就 `closeAllConnections()`
      // （`wire-server.ts`），不留這一段，旗標只在同一個 macrotask 裡亮過，沒有任何請求看得到。**只有 `/readyz` 被抓過才等**：
      // 沒有監控在看，等了也沒人聽（測試與一次性使用不付這個代價）。時間窗屬於整體 5 秒收尾上限，所以設定上限 2000。
      // 致命例外的收尾（`drain: false`）不等：理由見 {@link RunningServe.close}。旗標照立，`/readyz` 照回 503。
      if (
        drain &&
        opsConfig.probes.enabled &&
        opsConfig.probes.drainMs > 0 &&
        opsEndpoints.readyzProbed()
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, opsConfig.probes.drainMs));
      }
      const failures: unknown[] = [];
      const attempt = attemptInto(failures);
      // 每輪標籤在關 handler 之前停（#3950），兩種一起中止、不等端點；補貼沒做完的留在工作檔。
      // 關掉的 handler 自己也不收補貼（`turnLabelWriter`），先停只是不讓它空轉到行程結束。
      const backfillStopped = labelBackfill?.close();
      const spoolStopped = stopBackfillSpool?.();
      liveTurnLabels.haltAll();
      await attempt(() => backfillStopped);
      await attempt(() => spoolStopped);
      await attempt(() => mcpHostReport?.close());
      await attempt(() => mcpAdminHost?.close());
      await attempt(() => memoryGauge?.stop());
      await attempt(() => opsMetrics?.stop());
      await attempt(() => server.close());
      await attempt(() => servedHandler.close());
      return failures;
    })());

  return {
    url: server.url,
    ...(turnStats !== undefined && { turnStats }),
    home: resolveHarnessHome(env),
    warn,
    historyShadow,
    ...(options.conversation !== undefined && {
      conversationHandler: sessionStore === undefined ? holdUnpersisted(handler) : handler,
    }),
    ...(root.tree instanceof LeafTree && { kernelTree: root.tree }),
    stopAdmission: () => {
      closing = true;
      servedHandler.stopAdmission();
    },
    closeListener: async () => {
      await shutListener(true);
    },
    close: async (options) => {
      const failures = [...(await shutListener(options?.drain !== false))];
      const attempt = attemptInto(failures);
      await attempt(() => threadSearch?.close());
      await attempt(() => turnStats?.close());
      await attempt(() => threadIndex?.close());
      // 背景還在寫的 `failed`：收完再回，不然關掉之後（測試刪暫存目錄）才落地。不 reject。
      await attempt(() => failureRecorder.flush());
      // 換票的稽核最後關：server 關掉之後不會再有換票，合併中的計數這時才寫得完整。
      await attempt(() => embedAudit?.close());
      await attempt(() => accountAudit?.close());
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          `serve 收尾有 ${String(failures.length)} 步失敗：${failures.map(errorChain).join('; ')}`,
        );
      }
    },
  };
}

/** 收尾逾時、強制結束之前印的那一行。 */
function shutdownTimeoutNotice(code: number): string {
  return `serve 收尾逾時（${String(PROCESS_SHUTDOWN_TIMEOUT_MS)} 毫秒）：還有沒排空的，可能有沒寫進會話日誌的（重啟後不在）；以退出碼 ${String(code)} 強制結束`;
}

/** {@link installServeProcessLifecycle} 需要的那一片 `process`：fail-loud 那幾個事件，加上兩個訊號與退出碼。 */
export type ServeProcess = FailLoudProcess & {
  on(event: 'SIGTERM' | 'SIGINT', handler: () => void): unknown;
  exitCode: number | string | null | undefined;
};

/** {@link installServeProcessLifecycle} 交回的把手。 */
export interface ServeProcessLifecycle {
  /** `runServe` 起來之後交進來。之前的訊號與致命例外沒有 serve 可收，直接結束（macOS 原生已經起好的一對由 `exit` handler 當場收掉）。 */
  attach(running: RunningServe): void;
  /** 解除 fail-loud 的兩個 handler（訊號的不解除，行程結束前都在）。 */
  uninstall(): void;
  /**
   * 跟 `SIGTERM` 同一條收尾、回 0。對話行程與前台的 stdin 讀到 EOF 走這裡（`conversation-process.ts`、`front-process.ts`）。
   * 收尾已經在跑就不做事：不算第二次訊號，否則先收到 SIGTERM（systemd 對整個控制群組送）、再讀到監督行程的 EOF 時，
   * `/readyz` 的時間窗會被砍掉。
   */
  stop(): void;
}

/**
 * 行程層的收尾：**訊號與致命例外共用同一份、記住自己的 dispose**。
 *
 * - 訊號（`SIGTERM` 回 0、`SIGINT` 回 130）走 {@link createProcessShutdown}：5 秒上限、收尾中再來一次就當場結束。
 *   **`close()` 拒絕時兩者都回 1**：有東西沒收好（會話日誌沒落盤這類），監管程式要從退出碼看得出來。
 *   逾時與第二次訊號回訊號的碼：那兩條沒有等到 `close()` 的結果。
 *   **逾時多印一行「還有沒排空的」**到標準錯誤與伺服器日誌：碼跟正常停止一樣，
 *   監控要靠這一行分出逾時結束。沒有這一行只代表沒有逾時：第二次訊號同樣沒排空，也不印，那是操作的人自己說不等了。
 * - 未處理的 rejection／未捕捉的例外走 {@link installFailLoud}：印一行帶標籤的診斷，最多等 2 秒走**同一份** dispose，
 *   然後以 1 結束。**不讓 serve 存活**：一條 thread 的半套狀態被其他人繼續用，比全部重連更糟。
 * - 兩邊等同一顆 promise，所以收尾進行中來另一邊，`running.close()` 只跑一次；退出碼以**先到的**為準
 *   （誰先開始收尾，誰的 `.then` 先掛在那顆 promise 上、先叫 `exit`；兩個 handler 的註冊順序不影響）。
 *
 * **在 `serveMain` 裡、`runServe` 之前裝，不在 `runServe` 裡裝**：`runServe` 被許多測試在 vitest 行程裡直接叫，它們自己掛
 * `unhandledRejection` 計數，裝在裡面會搶走那些測試的判準、還會叫真的 `process.exit`。
 *
 * @param proc - 要註冊的行程；測試注入假的。
 * @returns 把手：`runServe` 起來之後 `attach`。
 */
export function installServeProcessLifecycle(proc: ServeProcess = process): ServeProcessLifecycle {
  let running: RunningServe | undefined;
  let disposal: Promise<void> | undefined;
  let closeFailed = false;
  // **誰先開始收尾誰決定要不要等 `/readyz` 時間窗**：訊號等，致命例外不等。兩邊仍共用同一顆 promise，
  // 所以訊號先到、致命隨後時，致命路徑也在同一個收尾裡（它自己的 2 秒上限仍在 `installFailLoud`）。
  const disposeWith = (drain: boolean): Promise<void> =>
    (disposal ??= (async () => {
      if (running === undefined) return;
      try {
        await running.close({ drain });
      } catch (error) {
        // 控制器在收尾失敗時只強制結束、不講原因；會話日誌寫不下去是這裡最該聽見的那種。
        console.error(errorMessage(error));
        closeFailed = true;
        throw error;
      }
    })());
  // Ctrl-C 要走完 dispose：子行程與檔案控制代碼都掛在那裡。**第二次訊號當場結束**、
  // 收尾有上限。所以用 `on` 不用 `once`：`once`
  // 用掉之後第二次落回預設動作，是同一個結果但不是政策。
  const shutdown = createProcessShutdown(
    () => disposeWith(true),
    (code) => {
      proc.exit(closeFailed ? 1 : code);
    },
    (code) => {
      proc.exitCode = code;
    },
    PROCESS_SHUTDOWN_TIMEOUT_MS,
    (code) => {
      const line = shutdownTimeoutNotice(code);
      console.error(line);
      running?.warn(line);
    },
  );
  let stopping = false;
  // SIGTERM 是監管者的一般停止要求，回 0；SIGINT 是使用者中斷，回 130。
  proc.on('SIGTERM', () => {
    stopping = true;
    shutdown.interrupt(0);
  });
  proc.on('SIGINT', () => {
    stopping = true;
    shutdown.interrupt(130);
  });
  const uninstall = installFailLoud('nexus-agent serve', proc, () => disposeWith(false));
  return {
    attach(next) {
      running = next;
    },
    uninstall,
    stop() {
      if (stopping) return;
      stopping = true;
      shutdown.interrupt(0);
    },
  };
}

/**
 * `nexus-serve` 的整個啟動，由 `serve.ts` 呼叫，一個行程只叫一次。`per-thread` 在這裡 `execve` 成監督行程、不會回來；
 * 只印東西的旗標交給 `runServe`，macOS 的 `composition` 起 serve 加一對（`serve-composition.ts`），兩者都在 `process` 上裝收尾
 * （{@link installServeProcessLifecycle}）。不 reject：失敗印到 stderr、`process.exitCode` 設成 1 後回傳。
 */
export async function serveMain(): Promise<void> {
  const argv = process.argv.slice(2);
  // `per-thread` 在這裡換成監督行程，不會回來；排在裝收尾之前，換掉之前這個行程什麼都還沒起。
  // 旗標壞了不換：交給 `runServe` 報，訊息與退出碼跟行程內的 server 一樣。
  let parsed: ServeInvocation | undefined;
  try {
    parsed = parseServeArgs(argv);
  } catch {
    parsed = undefined;
  }
  let launch: false | CompositionLaunch = false;
  try {
    if (parsed !== undefined) {
      launch = launchProcessModel({
        argv,
        flag: parsed.processModel,
        ...(parsed.agentLoop !== undefined && { agentLoop: parsed.agentLoop }),
        env: process.env,
        platform: process.platform,
        warn: (line) => console.error(line),
        // 解不出來不擋啟動：落盤掛著的話對話行程自己會拋同一個錯。
        sessionLogRoot: () => {
          try {
            return resolveSessionLogDir(parsed, process.cwd(), process.env);
          } catch {
            return undefined;
          }
        },
      });
    }
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
    return;
  }
  const lifecycle = installServeProcessLifecycle();
  try {
    const running =
      launch === false || parsed === undefined
        ? await runServe({ argv })
        : await (
            await import('./serve-composition.js')
          ).startServeComposition({
            argv,
            invocation: parsed,
            launch,
            env: process.env,
            cwd: process.cwd(),
            exit: (code) => process.exit(code),
          });
    if (running === undefined) {
      lifecycle.uninstall();
      return;
    }
    lifecycle.attach(running);
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
