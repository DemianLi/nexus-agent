/**
 * 線的 server 端：一個 `(Request) => Response` 的 handler。
 *
 * **不綁 port 是刻意的。** 這一整條線在測試裡跑得完——零 port、零網路、零憑證，而 CI 上沒有任何服務憑證，測試必須自足。
 *
 * 錯誤分兩層：
 *
 * - **載體層**用 HTTP status：403（來源不可信）、401（沒有有效的瀏覽器會話）、
 *   415（media type 不是 JSON）、400（body 不是 JSON）、404（路徑不指向任何 method）。
 * - **協定層**用 200 ＋ error 封包：封包形狀不對、method 與路徑不合、要的功能沒實作。
 *
 * 那個 415 是安全閘不是潔癖：瀏覽器對 `text/plain` 之類的「simple POST」不發
 * preflight，只收 `application/json` 等於逼出一個這個 server 從不回答的 preflight。
 *
 * **它擋得住跨站，擋不住 DNS rebinding**——被 rebinding 的頁面在瀏覽器眼裡是同源，preflight
 * 根本不發。那一條由排在它前面的 403 擋，判準見 [`request-trust.ts`](./request-trust.ts)。
 *
 * **圍欄不建立身分**：curl 帶一個 loopback 的 `Host` 就過得去。緊接在它後面的 401 才是身分——
 * 瀏覽器會話 cookie（先 403、再 401，都在路徑判斷之前），
 * 見 [`browser-auth.ts`](./browser-auth.ts)。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import type {
  HostToolDeclaration,
  Command,
  CommandResponse,
  GoalPauseState,
  ThreadDeleteError,
  ThreadRestoreError,
  EventStreamRequest,
  FileReferenceListResponse,
  SessionReferenceCandidate,
  SessionReferenceListResponse,
  SkillEntry,
  SkillListResult,
  SlashListResult,
  SlashMethod,
  SlashRunResult,
  ThreadHistoryQuery,
  ThreadHistoryResponse,
  TrajectoryTurnDetail,
  TrajectoryTurnResponse,
  ThreadEventsResponse,
  AccountRole,
  ThreadHistoryResult,
  ThreadActivityKind,
  ThreadListResponse,
  ThreadManagementMethod,
  ThreadSearchResponse,
  ThreadFeedFrame,
  ThreadSearchResult,
  UplinkMethod,
  RpcMethod,
  ImageMediaType,
  PromptAttachment,
  UploadResponse,
  AttachmentReadResponse,
  WireErrorCode,
  WireChannel,
  FeedbackMethod,
  ModelMethod,
  SubagentKind,
  WireFeedbackRating,
  DeliverableBytes,
  DeliverableMethod,
  DeliverableReadError,
  DeletedThread,
  DeliverableRefusalCode,
  PermissionCatalog,
} from '@nexus/wire';
import {
  hostToolResponseProblem,
  THREAD_EVENTS_PAGE_MAX,
  THREAD_LOG_MEDIA_TYPE,
  threadLogFileName,
  THREAD_FEED_PATH,
  DELETED_THREADS_PATH,
  THREAD_SEARCH_PATH,
  THREADS_PATH,
  pageThreadList,
  parseThreadListQuery,
  canonicalClientTimeZone,
  DELIVERABLE_READ_BYTES_METHOD,
  DELIVERABLE_READ_METHOD,
  encodeBinaryResult,
  encodeSseData,
  encodeSseFrame,
  errorResponse,
  isGoalMethod,
  isModelMethod,
  isPermissionMethod,
  isThreadManagementMethod,
  isSubagentListMethod,
  isSubagentMention,
  MODEL_DOES_NOT_SUPPORT_IMAGES,
  ATTACHMENT_NOT_FOUND,
  UPLOAD_NAME_PARAM,
  isDeliverableMethod,
  isFeedbackMethod,
  isQueueUpdateMethod,
  isRpcMethod,
  isRunCancelMethod,
  isSubagentMethod,
  QUEUE_ITEM_NOT_FOUND,
  REQUEST_ID_MAX_LENGTH,
  RUN_START_MODES,
  SERVER_CLOSING,
  STEER_UNAVAILABLE,
  SUBAGENT_AT_CAPACITY,
  SUBAGENT_CLOSED,
  SUBAGENT_NOT_FOUND,
  TRAJECTORY_PROJECTION,
  TURN_NOT_FOUND,
  SUBAGENT_SEND_METHOD,
  THREAD_AT_CAPACITY,
  THREAD_HISTORY_TOO_DEEP,
  THREAD_NOT_BOUND,
  THREAD_NOT_EMBEDDED,
  THREAD_NOT_OWNED,
  THREAD_IS_SUBAGENT,
  THREAD_LOG_BUSY,
  THREAD_DELETED,
  THREAD_LOG_TOO_LARGE,
  THREAD_ROOT_MISMATCH,
  THREAD_WRITER_HELD,
  isSkillMethod,
  isSlashMethod,
  isWireChannel,
  SessionReferenceError,
  successResponse,
  RPC_PARAMS_NOT_IMPLEMENTED,
  paramsDeclarationProblem,
  unknownParamKeys,
} from '@nexus/wire';
import type {
  AgentLoopKind,
  AttachmentRef,
  ColdStoredSession,
  CommandRegistrationPoint,
  ProjectionRegistrationPoint,
  FeedbackCategory,
  FeedbackService,
  PageContextRef,
  SessionEvent,
  SessionLog,
  SessionRegistry,
  SpillStore,
  StoredSessionHeader,
  DelegationToolName,
  SubagentMentionRef,
} from '@nexus/core';
import {
  carriedEventsBeforeV58,
  errorChain,
  FEEDBACK_CATEGORIES,
  FeedbackDurabilityUnavailableError,
  FeedbackLogCorruptionError,
  forkBoundaryOf,
  humanMessageRejection,
  PAGE_CONTEXT_LABEL_MAX,
  ProjectionDetailError,
  SessionAlreadyOwnedError,
  SessionLogTooLargeError,
  userContent,
} from '@nexus/core';
import { errorMessage } from './error-message.js';
import { childForkSeed } from './thread-fork.js';
import { OWNER_PRINCIPAL, principalMayReach } from './wire-principal.js';
import { parsePath } from './thread-route.js';
import { roleMayReach } from './route-roles.js';
import { threadEventsPage } from './thread-events-page.js';
import type { AccountPrincipal, EmbedPrincipal, WirePrincipal } from './wire-principal.js';
import { WriterExitLimit } from './writer-exit-limit.js';
import type { LogDownloadRecord } from './accounts/account-audit.js';
import type { GoalId } from '@nexus/goal';
import type { CommandExecutor } from '@nexus/commands/executor';
import type { WorkspaceChanges } from '@nexus/plugin-workspace-changes';
import {
  CommandAttachmentRejected,
  createCommandExecutor,
  runsWhileBusy,
} from '@nexus/commands/executor';
import { AttachmentError } from './attachment-store.js';
import { CHECKPOINT_DEPTH_EXCEEDED } from './checkpoint-serde.js';
import { answerElicitation } from './mcp-elicitation.js';
import { referencedImage } from './attachment-reference.js';
import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from './attachment-store.js';
import { admitImages, ImageIntakeError } from './image-intake.js';
import { isBackgroundRunId } from './background-run-id.js';
import { BackgroundSubagentError } from './background-subagents.js';
import type { BackgroundSubagentControl, BackgroundTurnFailure } from './background-subagents.js';
import type { AttachSessions } from './session-attach.js';
import { HistoryQueryError, historyPage } from './conversation-history.js';
import type { SessionReferenceReader, SessionReferenceVisibility } from './session-reference.js';
import { referenceBudgetBytes } from './session-reference-budget.js';
import type { SessionReferencePolicy } from './session-reference-budget.js';
import { sessionReferenceConfigSchema } from './settings/session-reference.js';
import type { SessionReferenceConfig } from './settings/session-reference.js';
import type {
  DeliverableRefusal,
  DeliverableResult,
  LocatedDeliverable,
} from './deliverable-files.js';
import {
  locateDeliverable,
  locateDeliverableFile,
  readDeliverableBytes,
  readDeliverablePage,
} from './deliverable-files.js';
import { readDeliverableWindow, resolveDeliverableWindow } from './deliverable-window.js';
import { listFileReferences, WorkspaceFileSearch } from './file-references.js';
import {
  deliverableFilesConfigSchema,
  type DeliverableFilesConfig,
} from './settings/deliverable-files.js';
import { SESSION_LEDGER_UNITS } from './session-totals-host.js';
import { renameThreadTitle, ThreadTitleInvalidError } from './session-title.js';
import type { AttachSessionTitleLlm, SessionTitleDetach } from './session-title-llm.js';
import type { TurnLabelAttachment } from './turn-labels/turn-label-llm.js';
import {
  backfillResponse,
  createLocalTurnLabelWriter,
  parseBackfillOrder,
  parseCorrectionInput,
} from './turn-labels/turn-label-writer.js';
import type { TurnLabelWriter } from './turn-labels/turn-label-writer.js';
import {
  DEFAULT_THREAD_TITLE_MAX_TITLE_BYTES,
  threadTitleConfigSchema,
} from './settings/thread-title.js';
import type { ThreadTitleLimits } from './session-title.js';
import { normalizeThreadSearchQuery, ThreadSearchError } from './thread-search.js';
import type { LiveThread, ThreadSearchErrorKind } from './thread-search.js';
import type { SkillCatalog } from './skill-catalog-wire.js';
import { EMBED_COMMAND_METHODS, EMBED_ROUTE_KINDS, withoutEmbedPrefix } from './embed/profile.js';
import { EMBED_REFUSED_HEADER } from './forwarded-principal.js';
import type { ThreadProfile } from './embed/profile.js';
import {
  mayAccountDownloadLog,
  mayAccountOpenThread,
  mayOpenEmbedThread,
  ownerToRecord,
  referenceVisibleTo,
} from './embed/thread-owner.js';
import type { ThreadOwner } from './embed/thread-owner.js';
import type {
  AccessRecord,
  EmbedAccessRoute,
  EmbedAudit,
  EmbedAuditIdentity,
} from './embed/audit.js';
import { IDENTITY_TABLE_STAT_INTERVAL_MS } from './embed/identities.js';
import type { EmbedCookieRefusal, EmbedCookieVerdict } from './embed/session.js';
import { hostToolsDeclarationProblem } from './host-tools.js';
import type { HostToolsSlot } from './host-tools.js';
import { toolTextConfigSchema } from './settings/tool-text.js';
import type { ToolTextConfig } from './settings/tool-text.js';
import type { GoalDriverPort } from './goal-driver.js';
import { isTrustedWireRequest } from './request-trust.js';
import { ResumeWorkspaceConflictError } from './resume-guards.js';
import { readProjectionChildSeeds } from './projection-children.js';
import type { StoredThreadAccess, StoredThreadList } from './session-list.js';
import type { ModelSelectionHost } from './model-selection-host.js';
import type { PumpAgent, QueueAction, TurnFailedReport } from './thread-pump.js';
import { StreamCutError, sseResponse } from './sse-response.js';
import type { LiveRowBinding } from './plugin-live-versions.js';
import { ThreadFeed } from './thread-feed.js';
import { ThreadPump } from './thread-pump.js';
import type { TurnClock } from './turn-clock.js';
import { TurnEdges } from './turn-edges.js';
import {
  ThreadActiveError,
  ThreadArchivedPinError,
  ThreadUnknownError,
} from './thread-organization.js';
import type { ThreadOrganization } from './thread-organization.js';
import { ThreadDeletionError } from './thread-deletion.js';
import type { ThreadDeletionErrorCode } from './thread-deletion.js';

/**
 * 一個 thread 的 agent 與它的清理函式。
 *
 * **`dispose` 是必填的**，因為忘記它的代價看不見：`createNexusAgent` 回的正是這個
 * 形狀，而 MCP plugin 底下是 stdio 子行程——只收 pump 不 dispose agent 的話，
 * 每開一個 thread 就漏一組子行程，而且不會有任何錯誤訊息。
 */
export interface ThreadAgent {
  readonly agent: PumpAgent;
  /**
   * 這個 agent 的圖裡掛沒掛插話的載體（`createNexusAgent`
   * 回的那一格）。**省略即沒掛**：那時插話退成排隊、`queue.update` 的 `steer` 回 `steer_unavailable`，不會放進一條沒人領的
   * `next-step`。
   */
  readonly stepInbox?: boolean;
  /**
   * 這條 thread 自己的外溢存檔服務（`createNexusAgent` 回的那一格），選配。
   * 引用別的會話被截斷時，pump 把全文存進這裡、模型拿到讀得回的位址。**省略即沒有地方存**（沒開會話日誌、手搭的組裝），
   * 說明裡寫 `storage-not-configured`；產品路徑（`serve-run.ts`）有會話日誌時一律交。
   */
  readonly spillStore?: SpillStore;
  /**
   * 這個 thread 打得出哪些斜線命令。**必填**，理由同 `dispose`：忘記它的代價看不見。
   *
   * 給 `undefined` 一個預設值的話，組裝點漏傳就是一份空清單——瀏覽器那端看到的是
   * 「這裡沒有命令」，跟「真的沒註冊任何命令」一模一樣，而且沒有任何錯誤訊息。
   *
   * **只讀 `find` 與 `list`**：這條線不註冊任何東西。
   */
  readonly commands: Pick<CommandRegistrationPoint, 'find' | 'list'>;
  /**
   * 這個 thread 掛了哪些會話投影，選配。**省略即沒有投影**——
   * 手搭的測試組裝不必管；產品路徑（`serve-run.ts`）一律交，由 `projection-wire.test.ts` 的端到端驗收看著。
   * **只讀 `list`**：這條線不註冊任何東西。
   */
  readonly projections?: Pick<ProjectionRegistrationPoint, 'list'>;
  /**
   * 評分與評語的規則，選配。
   * 沒掛 `@nexus/plugin-feedback` 的組裝就沒有，那時四個回饋 method 回 `not_supported`。
   */
  readonly feedback?: FeedbackService;
  /**
   * 每一輪改動檔案的摘要與比較，選配。
   * 沒給 `--workspace` 的組裝就沒有，那時兩條 `changes` 路由一律 404——同「這台 server 不服務這份摘要」。
   */
  readonly workspaceChanges?: WorkspaceChanges;
  /**
   * 權限組合的目錄，選配。沒有圍堵（沒給 `--workspace`）或
   * `permission-presets` 那一列沒掛的組裝就沒有，那時 `permission.catalog` 回 `not_supported`、`permissions` 投影缺席。
   */
  readonly permissionPresets?: { catalog(): PermissionCatalog };
  /**
   * 使用者可以點名派的子代理，選配：`task` 實際收的那份（`createNexusAgent` 的 `subagentKinds`）。
   * **缺席就是這個組裝沒有清單**（手搭的組裝）：`subagent.list` 回 `not_supported`，`run.start` 帶 `mention` 也一樣。
   */
  readonly subagentKinds?: readonly SubagentKind[];
  /**
   * root 的模型手上的委派工具，選配：`run.start` 收下點名時蓋進
   * `mention.tool`，提示照它組字。有 {@link subagentKinds} 卻缺席（手搭的組裝）時不蓋，提示照 `task` 的字。
   */
  readonly delegationTool?: DelegationToolName;
  /**
   * 這條 thread 照哪一份設定檔組的，選配，省略即 `full`。
   * `embed` 的 thread 沒有斜線命令、不能點名子代理；嵌入連線只准碰 `embed` 的 thread。
   */
  readonly profile?: ThreadProfile;
  /**
   * 這條嵌入版 thread 的擁有者，選配：落盤的照 header，新的照開它的嵌入身分。
   * **缺席就是沒有擁有者**：嵌入身分打不開，主機擁有者照開。
   */
  readonly owner?: ThreadOwner;
  /**
   * 這條 thread 的宿主頁工具插槽（`createNexusAgent` 回的那一格），選配。
   * **缺席就是不收宿主頁工具**：`run.start` 帶 `host_tools` 回 `not_supported`。只有嵌入版的組裝有。
   */
  readonly hostTools?: HostToolsSlot;
  /**
   * 這條 thread 用 `/名字` 叫得出的技能（`skill-catalog-wire.ts`），選配。
   * **缺席就是這個組裝沒有技能清單**（手搭的組裝），`skill.list` 回 `not_supported`；產品路徑（`serve-run.ts`）一律交，沒掛 `skills` 那一列時
   * 由它自己回 `undefined`，同樣是 `not_supported`。
   */
  readonly skillCatalog?: SkillCatalog;
  /**
   * 每會話模型選擇，選配。沒帶 `--live`（假模型沒有型錄）的組裝就沒有，
   * 那時 `model.catalog`／`model.select` 回 `not_supported`，web 據這個碼把模型座藏起來。
   */
  readonly modelSelection?: ThreadModelSelection;
  dispose(): Promise<void>;
  /**
   * 把這個 thread 的**每一份**會話日誌接上遙測與參與者，**必填**。
   *
   * 兩件事是一個口，答案都來自 `createCliAgent`（掛了什麼 plugin 決定有沒有遙測後端、有沒有參與者），
   * 而且**一律要接**：做成選配的話，`serve.ts` 少轉交了不報錯，後果是 web 上每條 thread 的參與者整個消失、
   * 或遙測一筆都不送，而 CLI 照常所以本機看不出來。接線點仍在這裡（pump 建好的那一刻），
   * 因為註冊表是 pump 建的、知道有沒有掛後端的是組裝點，兩邊只在這個口碰得到面。
   *
   * **參與者那一份同時是模型工具那條線。** 綁上註冊表之後，plugin 註冊的工具才問得出「我這次呼叫該寫進哪一份日誌」
   * （`registry.sessions.forCall`）。漏了它，`@nexus/core` 的測試照樣全綠，而 web 那端每一個 thread 的域狀態都不存在。
   *
   * 見 {@link AttachSessions}。
   */
  attachSessions: AttachSessions;
  /**
   * 把這個 thread 的**每一份**會話日誌接上落盤，選配。
   *
   * **這一條與上面那個口不同層**：那兩件事的答案來自 `createCliAgent`（掛了什麼 plugin
   * 決定有沒有遙測後端、有沒有參與者），而落盤是**一台 server 一份**的答案——開不開由清單上 `session-persistence` 那一列講（`runServe` 起動期解一次），寫去哪裡
   * 由**呼叫方式**講（`serve-run.ts` 的日誌根：`--session-log`，沒給就是 harness home 底下的
   * `sessions`）。所以組裝點是 `runServe` 自己的閉包，不是 `createCliAgent` 的回傳值。
   *
   * **選配**：`serve` 只在清單把那一列關掉時不給；另外就是這個 handler 的其他組裝（wire 測試那些手搭的）。
   *
   * **一個行程一個 store，一條 thread 一次接線。** store 落在會話根按專案分的那一格，整個
   * 行程共用；每條 thread 的 root session id 就是它的 `threadId`，所以那一格底下一條
   * thread 一個檔（檔名的單射性見 `jsonl-session-store.ts` 的 `safeBaseName`——
   * `threadId` 是呼叫端給的字串），重開之後同一條 thread 找得回自己那一份。
   *
   * 前面那個 `attachSessions` 接的三件事是觀察者，這一個是出口，所以排在最後——同 `cli.ts` 的接線順序。
   *
   * @param sessions - 這個 thread 的會話註冊表。
   * @returns 收掉這次接線的方法（`dispose` 會排空並關檔；`abandon` 不排空、只關檔，給還沒發佈就組裝失敗的分叉子 thread，
   *   沒給的照 `dispose` 收），或沒開落盤時的 `undefined`。
   */
  attachPersistence?(sessions: SessionRegistry):
    | {
        flush(): Promise<void>;
        /** 只排還沒過耐久屏障的那幾份（core `attachSessionPersistence` 的 `flushPending`）。 */
        flushPending?(): Promise<void>;
        dispose(): Promise<void>;
        abandon?(): Promise<void>;
        /** root 那一份檔的 header（core `attachSessionPersistence` 的 `rootHeader`）：搜尋拿它跟盤上那份比。 */
        rootHeader?(): StoredSessionHeader | undefined;
      }
    | undefined;
  /**
   * 把 LLM 標題接到這條 thread 的 root 日誌上，選配。
   * 沒帶 `--live`、或清單把 `thread-title-llm` 那一列關掉，`createCliAgent` 就不給，那時只有退回標題。
   *
   * 它跟其他四條一樣住在組裝點：模型與設定是 `createCliAgent` 那一次組裝的，日誌是 pump 建的。
   */
  readonly attachTitle?: AttachSessionTitleLlm;
  /**
   * 把每輪標籤接到這條 thread 的 root 日誌上（#3950），選配。沒帶 `--live`、或 `turn-label-llm` 那一列關掉（出廠）就不給。接法同 {@link attachTitle}。
   */
  readonly attachTurnLabels?: (
    log: SessionLog,
    warn: (message: string) => void,
  ) => TurnLabelAttachment;
  /**
   * 組出續行排程器要問域的四件事。**沒開 `--goal-driver` 就整個不給**，那時這條 thread
   * 一輪都不會自己排。
   *
   * `log` 是 getter 而不是一份日誌，因為日誌由 {@link ThreadPump} 建，而 port 要在 pump
   * 之前組好——它是 pump 的建構參數。同一個理由讓 `flush` 也是延後綁的：耐久協調器接在
   * pump 之後。
   *
   * @param log - 讀這條 thread 的 root 日誌。
   * @param flush - 排隊前的耐久檢查點。
   * @param waitForChildren - 等背景子代理停下來；同樣延後綁（背景 host 由 `attachSessions` 之後才拿到），沒有背景 host 時回 `false`。
   * @returns 排程器那一側。
   */
  goalDriver?(
    log: () => SessionLog,
    flush: () => Promise<void>,
    waitForChildren?: (signal?: AbortSignal) => Promise<boolean>,
  ): GoalDriverPort;
  /**
   * 人改目標的把手（`goal.pause`）：讀目前的目標、暫停它。
   *
   * **跟續行排程器無關**——`--no-goal-driver` 的組裝也給（只要有 goal 域）。暫停不經 `goal-round-driver`。所以 `goal.pause` 與 `/goal pause` 打到同一個服務。
   * 缺席＝這個組裝沒有 goal 域（`goal.pause` 回 `not_supported`）。
   *
   * @param log - 讀這條 thread 的 root 日誌。
   */
  goalControl?(log: () => SessionLog): Pick<GoalDriverPort, 'goal' | 'pause'>;
  /**
   * root 日誌的 seed：這條 thread 以前寫過、這一次從會話根接回來時，上一個行程留下的事件。省略即一份新日誌。
   *
   * 它交給 {@link ThreadPump}，因為註冊表是 pump 建的；落盤那一側（往原檔續寫、只寫還沒存的
   * 後綴）歸 {@link attachPersistence}，由組裝點自己記著。
   */
  readonly rootSeed?: readonly SessionEvent[];
  /**
   * 這一次組裝的工作區根，**沒給 `--workspace` 就是 `undefined`**。serve 上這是**這條 thread 的可寫根**（私有根，
   * 舊 thread 才是 `--workspace`），落盤關掉時是 `undefined`。
   *
   * 兩支交付讀檔方法拿它當錨。**由組裝點交出來，不是這裡算的**——算它的是
   * `createCliAgent`，而呼叫端不准再寫一次 `resolve(cwd, ...)`（見 `cli.ts` 的
   * `resolveWorkspaceRoot`）。
   */
  readonly workspaceRoot?: string;
  /**
   * **接回來那份日誌的 header 記的工作區根**，沒續接、或那份 header 沒記那一格就是 `undefined`。
   *
   * 它跟 {@link workspaceRoot} 是兩個來源：這一格來自磁碟上的 header，那一格來自這一次的
   * 可寫根。**兩個都有值的時候它們一定相等**——續接守衛在續接那一刻就擋下了不等的情形
   * （CLI 是 `assertSameWorkspaceRoot`；serve 是 `thread-roots.ts` 的 `createThreadPlacer`，續接時可寫根就是 header 記的那一個）——
   * 而 `locateAt` 對不等**再拒一次**，理由見那裡。
   *
   * **是 header 有沒有那一格，不是 `version >= 13`。** 一份 12 的日誌被 13 接回來之後 header 的
   * `version` 會被覆寫成 13，而那一格仍然不在（續接不回填，見 `session-store.ts` 的版本 13
   * 那一段）；照版本號判就會替那些更早的事件宣稱一個沒人驗證過的錨。
   */
  readonly resumedWorkspaceRoot?: string;
}

/**
 * 分叉出來的子 thread 要從什麼長出來，交給 {@link WireHandlerOptions.createAgent}。
 *
 * 交給 {@link WireHandlerOptions.createAgent} 的有兩樣：seed（`buildForkSeed` 的結果），
 * 與來源的 header（新 header 的 `cwd` 與根照抄它、`parentSession` 指向它）。**這裡不寫檔**：落盤照常延遲到第一次 flush 才實體化，
 * 組裝失敗磁碟上什麼都不留。
 */
export interface ThreadForkSeed {
  /** 來源 thread 冷讀回來的 header。 */
  readonly sourceHeader: StoredSessionHeader;
  /** 子 thread 的 root 日誌從這一份開始：來源到切點的前綴、inherited 標記，再加清空佇列的 `inbox/spliced`。 */
  readonly seed: readonly SessionEvent[];
  /** 子 thread 的 header 要記的 `StoredSessionHeader.eventsBeforeV58`；0 筆就沒有。 */
  readonly eventsBeforeV58?: number;
}

/** 見 {@link WireHandlerOptions.threadLog}。 */
export interface ThreadLogPort {
  /** 帳號現在在帳號簿上的角色；查不到回 `undefined`。 */
  accountRole(accountId: string): AccountRole | undefined;
  /** 這條 thread 目前那個世代的日誌檔；沒有回 `undefined`。 */
  read(
    threadId: string,
  ): Promise<{ readonly fileName: string; readonly bytes: Uint8Array } | undefined>;
  /** 記一筆下載（帳號記帳號與那一次登入，主機擁有者記 `byHostOwner`），寫好才 resolve；拋錯就不送。 */
  recordDownload(record: LogDownloadRecord): Promise<void>;
}

/** 十進位的非負整數；別的（空字串、負號、小數、超出安全整數）一律 `undefined`。 */
function wholeNumberOf(text: string | null): number | undefined {
  if (text === null || !/^\d+$/u.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** 會話日誌下載收的 thread id：碰檔案系統之前先過這一道，`../` 這類字元回 400。 */
const THREAD_LOG_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export interface WireHandlerOptions {
  /**
   * 放手寫入方（{@link WireHandler.releaseWriter}）時等閒置的上限（毫秒）；超過就拋，不硬撤。省略就是 30 秒。測試用它縮短，
   * 產品路徑不設。
   */
  readonly releaseIdleWaitMs?: number;
  /**
   * 刪除會話的閘門：這條 thread 正在刪或已刪就回原因。
   * 組裝之前（等完收尾之後也一樣）查一次，觀察（{@link observeThread}）也查。沒給就不擋。
   */
  readonly deletionGate?: {
    hiddenReason(threadId: string): Promise<'deleting' | 'deleted' | undefined>;
    /** 列表與搜尋要藏起來的 thread id（刪除中與已刪除）。 */
    hiddenIds?(): Promise<ReadonlySet<string>>;
  };
  /**
   * 刪除、復原與已刪除清單的入口，由 `serve-run.ts` 接到
   * `ThreadDeletions`（已綁本專案格）。失敗照 `ThreadDeletionError` 的代碼翻成協定碼。缺席＝沒接落盤，回 `not_supported`。
   * 刪除的 `actor` 是發請求的身分（`wire-principal.ts`），寫進意圖與日誌。
   */
  readonly threadDeletion?: {
    delete(request: { threadId: string; actor: WirePrincipal; title?: string }): Promise<{
      readonly deletedAt: number;
      readonly expiresAt: number;
    }>;
    restore(request: { threadId: string; actor: WirePrincipal }): Promise<void>;
    /** 每一筆帶是誰刪的（`deletedBy`）：帳號只看得到、也只復原得了自己刪的；那一格不上線。 */
    deleted(): Promise<readonly (DeletedThread & { readonly deletedBy?: WirePrincipal })[]>;
  };
  /**
   * 一個 thread 一個 agent。第一次碰到這個 thread 時呼叫。
   *
   * @param fork - 這條是剛分叉出來的子 thread（`thread.fork`）：不讀磁碟，從這一份 seed 組裝，其餘照續接那條路。
   * @param profile - 這條 thread 要是新的，照它組；已經落盤的照 header，分叉的照來源，不看它。
   * @param owner - 這條 thread 要是新的（不是分叉），記它當擁有者；已經落盤的照 header，分叉的不抄。只有嵌入身分開的新 thread 有。
   */
  createAgent(
    threadId: string,
    fork?: ThreadForkSeed,
    profile?: ThreadProfile,
    owner?: ThreadOwner,
  ): Promise<ThreadAgent>;
  /**
   * 落盤的 thread 是照哪一份設定檔開的、擁有者是誰，只冷讀 header、不建 agent。磁碟上沒有它回 `undefined`；
   * header 讀不了照拋。嵌入連線碰一條還沒載進記憶體的 thread 時先問這一支，不為一條會被拒的 thread 組 agent。
   * 子代理的會話回它的父會話的（`session-list.ts` 的 `storedAccessOf`）。
   * **缺席就是沒有落盤**：只看記憶體裡的。
   */
  storedAccess?(
    threadId: string,
  ): Promise<{ readonly profile: ThreadProfile; readonly owner?: ThreadOwner } | undefined>;
  /**
   * 冷讀一條落盤的 thread（分叉來源；搜尋也要用）：header 與整份事件，
   * 中斷的那一輪在記憶體裡補平（`readColdSession`）。**列表上看不到的回 `undefined`**（子代理的會話、別的 `cwd`，可見規則同列表），
   * 找不到也是 `undefined`；壞檔、版本太新照拋。**它不准碰 {@link createAgent}**，同 {@link listThreads}。
   *
   * **缺席就是沒有落盤**：`thread.fork` 回 `not_supported`（沒有會話日誌就沒有可以分的東西）。
   */
  readStoredThread?(threadId: string): Promise<ColdStoredSession | undefined>;
  /**
   * 會話日誌下載（`GET`／`HEAD /threads/:id/log`）要的帳號簿、日誌與稽核：只有前台有。**缺席就是沒有這條路由**（404）。
   */
  threadLog?: ThreadLogPort;
  /** 分叉出來的子 thread 用什麼 id（測試接縫）。省略即 `randomUUID()`。 */
  newThreadId?(): string;
  /**
   * 讀以前落盤的 thread（`GET /threads`），選配。
   *
   * **缺席就是「沒有落盤」**，那時列表回 `not_supported` 而不是空清單——同 `ThreadAgent.attachPersistence`
   * 用缺席表達「沒開落盤」的規矩。答案來自呼叫方式（serve 的日誌根），所以跟落盤一樣住在組裝點；
   * `serve` 只在清單把落盤那一列關掉時不給，另外就是手搭的組裝。
   *
   * **它不准碰 {@link createAgent}**：列表是冷讀，一條 thread 都不為它啟動。`running` 那一格由這個
   * handler 從手上活著的 thread 補，不從檔案猜。
   *
   * **`signal` 是這一個請求的**（客戶端斷線就中止，同 {@link searchThreads}）：
   * 實作要在每一份之間看它，不然一個被放棄的請求會把整份掃描做完（實測 1000 份 × 1 MB 約 2.6 秒的 CPU 白花）。
   */
  listThreads?(signal: AbortSignal): Promise<StoredThreadList>;
  /**
   * 釘選與封存的存放處（`thread-organization.ts`），選配。
   *
   * **缺席就是沒接**（沒落盤的組裝：釘選一條重啟就消失的 thread 沒有意義）：`thread.pin`／`unpin`／`archive`／`unarchive` 回
   * `not_supported`，`GET /threads` 不送那兩個集合，web 據這個碼把動作藏起來。給了就要同時給 {@link storedThreadKnown}。
   */
  readonly threadOrganization?: ThreadOrganization;
  /**
   * 落盤的會話裡有沒有這一條（釘選與封存的存在檢查：活著的，或存放處裡有）。實作是 `serve-run.ts` 用
   * `SessionStore.open(id, 'read')` 讀 header，並用列表的可見規則（`isListedThread`）過濾——**能釘的一定列得出來**。
   * **儲存體讀不動要拋，不要回 `false`**：壞掉的磁碟不是「沒有這條」。**同 {@link listThreads}，它不准碰 {@link createAgent}。**
   */
  storedThreadKnown?(threadId: string): Promise<boolean>;
  /**
   * 這個 id 是不是落盤的**子代理會話**（core 的 `isSubagentSessionHeader`）。
   * 只給 `run.cancel` 用——它不經 {@link createAgent}，所以閘不到那裡；實作是 `serve-run.ts` 冷讀 header（`open(id, 'read')`，不拿租約），
   * 沒有日誌回 `false`。省略＝沒有落盤，沒有子代理會話可言。**同 {@link listThreads}，它不准碰 {@link createAgent}。**
   */
  isSubagentSession?(threadId: string): Promise<boolean>;
  /**
   * 讀一個背景子代理自己的落盤日誌（唯讀冷讀）：`undefined`＝
   * 沒有這一份。**實作要自己確認它屬於 `threadId`**（header 的 `parentSession`），不然別條 thread 的編號讀得到。缺席＝沒開落盤，
   * 路由那時只讀得到載入著的 thread 記憶體裡的日誌。**同 {@link listThreads}，它不准碰 {@link createAgent}。**
   */
  readSubagentSession?(
    threadId: string,
    runId: string,
  ): Promise<readonly SessionEvent[] | undefined>;
  /**
   * 按內容搜以前的 thread（`POST /threads/search`），選配。實作是
   * `thread-search.ts` 的 `ThreadSearch.search`，失敗拋 `ThreadSearchError`。
   *
   * **缺席就是清單上沒掛 `thread-search` 那一列**（`disabled: true`）：查詢合法時一律回 `not_supported`，連沒有東西可搜
   * 也是。掛了但沒接落盤、
   * 或設成 `openAt: never`，由它自己回空或拋，不在這裡判。**同 {@link listThreads}，它不准碰 {@link createAgent}**。
   */
  searchThreads?(query: unknown, signal: AbortSignal): Promise<ThreadSearchResult>;
  /**
   * `@` 引用別的會話的候選（`GET /threads/:id/session-references`），選配。
   * 實作是 `session-reference-candidates.ts` 的 `SessionReferenceCandidates.list`。
   *
   * **缺席就是沒接落盤**：路由回 `{ available: false }`，web 整個不列會話那兩段。**同 {@link listThreads}，它不准碰 {@link createAgent}**——
   * 為了列候選把提問的那條 thread 建起來是反的。取消（web 每打一個字就取消上一次）時照樣拋出去，由載體收掉。
   *
   * @param threadId - 提問的那條 thread：候選不含它自己。
   */
  listSessionReferences?(
    threadId: string,
    query: string,
    signal: AbortSignal,
    visible?: SessionReferenceVisibility,
  ): Promise<readonly SessionReferenceCandidate[]>;
  /**
   * 精確讀一條被 `@` 的會話，選配。實作是
   * `session-reference-candidates.ts` 的 `SessionReferenceCandidates.read`，交給每條 thread 的 pump。
   *
   * **缺席就是這台 server 不收引用**：帶引用的 `run.start`／`queue.update` 回 `invalid_argument`，不悄悄收下再不展開。
   * 與 {@link listSessionReferences} 同進同出（都來自落盤的會話根），分開兩格是因為手搭的組裝可以只給其中一個。
   */
  readonly sessionReferenceReader?: SessionReferenceReader;
  /**
   * `session-reference` 那一列的值，選配：每則訊息最多引用幾條，
   * 與每條來源的位元組預算（`maxReferenceBytes` 或窗口的 `referenceContextFraction`）。`candidateLimit` 不在這裡，候選上限在
   * `serve-run.ts` 建 `SessionReferenceCandidates` 時給。**省略即 schema 的預設**，同 `toolText`。
   *
   * **預算跟著這條 thread 下一步會走的模型**：每條 thread 的 pump 在這裡組出 `SessionReferencePolicy`，窗口問該 thread 的
   * `modelSelection.nextContextWindow`，所以使用者在兩次引用之間換了模型，下一次就用新那顆的窗口。
   */
  readonly sessionReferenceSettings?: SessionReferenceConfig;
  /**
   * 瀏覽器會話的驗證。
   *
   * **必填，沒有「不驗」的選項**：這條線上每一條路由都能以 serve 擁有者的身分操作 agent，
   * 一個可以省略的開關遲早會被產品組裝省略。測試換的是密鑰（`fixtures.ts` 的 `TEST_BROWSER_AUTH`），
   * 不是這道檢查。
   */
  readonly auth: WireAuth;
  /**
   * per-thread 的對話行程：這個請求是前台停准入（{@link IdleSweepingWireHandler.stopAdmission}）之後轉來的。
   * 是的話**只這一個請求**照停准入處理：前台收尾不等於這個行程要收（前台換一個之後照常收），所以不叫 `stopAdmission`。
   * 只有對話行程的 socket 接這一項；前台與 single 不接，客戶端帶同名標頭也沒用（前台轉送前刪掉）。
   */
  readonly frontClosing?: (headers: Headers) => boolean;
  /**
   * 指名的非 loopback authority（`--trusted-host`），交給 `request-trust.ts` 的圍欄。省略就只認 loopback 與綁定的 IP。
   */
  readonly trustedHosts?: readonly string[];
  readonly bindHost?: string;
  readonly scheme?: 'http:' | 'https:';
  /**
   * 交付檔的三個上限，來自 plugin 清單上 `#settings/deliverable-files` 那一列。
   *
   * **選配，省略即那一列 schema 的預設值**——同 `LoginSessions` 的逾時那一格，省略是給手搭的
   * 測試用的，拿到的跟出貨清單一模一樣。產品路徑由 `serve-run.ts` 在起動期 `startupSetting` 解出來
   * 傳進來。
   *
   * **它是 server 的性質，所以在這裡而不是在 `ThreadAgent` 上**：這兩支方法住在這個閉包裡、
   * 一個 server 一次，`threadId` 是它們的參數。放進 `ThreadAgent` 會讓「每條 thread 的交付上限
   * 可以不同」變成一個可表達而沒有意義的狀態。
   */
  readonly deliverableLimits?: DeliverableFilesConfig;
  /**
   * 工具結果 meta 與壓縮摘要放上線的上限（結果文字不截）。
   *
   * **兩個消費點都在這個閉包底下**：即時那條走 `new ThreadPump(...)`，重播那條走
   * `historyPage(...)`。省略即 schema 的預設。
   */
  readonly toolTextLimits?: ToolTextConfig;
  /**
   * 退回標題的兩個上限。消費點與 {@link toolTextLimits}
   * 一樣是這個閉包底下的兩個：即時那條（pump 寫標題），重播那條（18 以前的日誌當場推）。省略即 schema 的預設。
   */
  readonly threadTitleLimits?: ThreadTitleLimits & {
    /** 使用者改名與模型標題的位元組上限（`#settings/thread-title`）；省略即預設。 */
    readonly maxTitleBytes?: number;
  };
  /**
   * 插件投影 frame 的合併視窗毫秒（`projection-flush` 那一列）。
   * 每條 thread 的 pump 吃同一個數字。省略即合併器的預設。
   */
  readonly projectionFlushMs?: number;
  /**
   * 每條下行（含全域那一條）排著的位元組上限（`downlink` 那一列的 `maxQueuedBytes`）。**省略即 {@link DEFAULT_DOWNLINK_MAX_BYTES}**（2 MiB）。
   *
   * 超限就只斷那一條線（它自己重連、重抓歷史），其他線不受影響；經 {@link warn} 講一行，不含 thread 內容。
   */
  readonly downlinkMaxBytes?: number;
  /**
   * 一輪的時鐘（`turn-timeout` 那一列）：每條 thread 的主對話與它的背景子代理
   * 吃同一個值，見 `turn-clock.ts`。**省略即不限**。
   */
  readonly turnClock?: TurnClock;
  /**
   * 行程裡最多同時有幾條 thread（`thread-capacity` 那一列的 `maxThreads`，
   * 保險絲第 2 級）。**省略就不限**，行為與沒有這個選項時逐位元組相同。
   *
   * 數的是 `threads.size`——含建構中的（promise 在 `createAgent` 之前就佔了位），建失敗刪掉就釋放。到了就拒收**新**的 thread：
   * 不呼叫 `createAgent`、不寫 `threads`，任何會經 `threadFor` 新建組裝的路都算（送訊息、讀歷史、續聊磁碟上的舊 thread）。
   * 已在行程裡的 thread 不受影響，不經 `threadFor` 的路（列表、`run.cancel`、回饋等）也不經過這一道。名額不會自己回來，
   * 要重啟 serve。每次拒收經 {@link warn} 講一行，含目前數量與上限。
   *
   */
  readonly maxThreads?: number;
  /**
   * 這台 server 的 `--agent-loop`，省略即 `langgraph`；要跟 `createAgent` 組出來的 loop 一致。它只決定人話的准入：`native` 時
   * 太大的人話在收下之前拒收（{@link sizeRejection}），`langgraph` 交給基座搬到 `/conversation_history/`。
   */
  readonly agentLoop?: AgentLoopKind;
  /**
   * 閒置多久（毫秒）之後把一條 thread 從行程裡撤掉（`thread-capacity` 那一列的 `idleEvictAfterMs`，
   * 保險絲第 1 級）。**省略就不逐出**，行為與沒有這個選項時逐位元組相同。
   *
   * **閒置＝下面每一條同時成立**，任何一條不成立就重新計時（條件全成立才開始計、中途忙了就歸零、到期才收，
   * 沒有「容量滿了先收最舊的」）：沒有 run 在跑、沒有掛著的中斷、送出佇列與插話佇列是空的；背景子代理沒有在跑／叫醒中／被中斷
   * 暫停而排著的輪次；沒有續行授權（目標 active 且 armed）也沒有一次續行排程在飛；沒有 LLM 標題在產生；沒有請求握著這條 thread
   * （含還在收本文、等附件的）；沒有斜線命令在跑；沒有下行掛著。「最後活動時間」在請求進出、下行掛上與放掉、pump 狀態變動時更新。
   *
   * 撤掉＝不重啟 serve 的前提下做「等價於重啟」那一半：磁碟上的日誌是真相，之後有人再開這條 thread 就照今天重啟後的路徑重組。
   *
   * 只有落盤開著才該給——沒有落盤的日誌只在記憶體裡，撤掉就沒了；`serve-run.ts` 只在 `sessionStore` 存在時傳。
   */
  readonly idleEvictMs?: number;
  /** 逐出掃描的間隔（毫秒）。省略即 `idleEvictMs` 的十分之一，夾在 1 秒到 30 秒之間。 */
  readonly idleEvictPollMs?: number;
  /**
   * 一條 thread 撤完之後叫一次：`serve-run.ts` 用它重寫 `plugin-snapshot.json`，
   * 讓檔裡不再列這條 thread 握著的設定版本。**錯誤被吞掉、只記一行 {@link warn}**：它擋不住逐出，也不會讓 thread 留在撤到一半的狀態。
   */
  readonly onThreadEvicted?: (threadId: string) => void | Promise<void>;
  /**
   * 對話行程：這個行程只放哪一條 thread，`undefined` 是還沒綁。
   * **給了就只認這一條**：路徑帶別的 threadId 的請求在認證之後、碰任何東西之前就回 `thread_not_bound`；`threadFor` 也擋，所以分叉出來的子 thread
   * 在這裡建不起來；`thread.fork` 直接回 `not_supported`（前台經內部路由 `fork-seed`／`fork-adopt` 做，見 `front-wire.ts`）。不帶 threadId 的路（列表、搜尋、全域下行）不受影響。省略就是不限 thread（一般 serve 的情形）。
   */
  readonly boundThread?: () => string | undefined;
  /**
   * 對話行程答前台的 `plugins`（{@link internalThreadPath}）：綁著的那條 thread 在這個行程裡綁著的列，前台拿去寫 plugin 對照快照。
   * 沒綁或沒維護是 `undefined`（答空的）。
   */
  readonly liveBindings?: (threadId: string) => readonly LiveRowBinding[] | undefined;
  /**
   * 對話行程答前台的 `turn-failures`（{@link internalThreadPath}）：一條 SSE，這個行程的回合失敗推給前台計數（`front-turn-failures.ts`）。
   * 缺席答 404（指標關著）。
   */
  readonly turnFailures?: () => Response;
  /**
   * 對話行程答前台的 `plugin-failures`（{@link internalThreadPath}）：`GET` 是一條 SSE，這個行程發現的「掛不上的列」與
   * 「插件自己停用」推給前台；`POST` 是前台的回條，本文讀不懂回 `false`。`front-plugin-failures.ts`。
   */
  readonly pluginFailures?: {
    readonly stream: () => Response;
    readonly ackBody: (body: unknown) => boolean;
  };
  /**
   * 這台 handler 手上沒有 thread、工作在別的行程裡跑（per-thread 的前台）：
   * 封存問「還有什麼在跑」、帶 `stopActivity` 時請它停，都問這一組，不看本地的記憶體。對話行程那一側答的是 {@link internalThreadPath}。
   */
  readonly threadActivityElsewhere?: {
    activity(threadId: string): Promise<readonly ThreadActivityKind[]>;
    stop(threadId: string): Promise<void>;
    /**
     * 刪除時放手寫入方：請那一條的對話行程停掉、等閒置、撤出。
     * 沒有行程就什麼都不做（沒有寫入方）；連不上就等它收完，最久到 `limit`。缺席＝不是 per-thread 的前台。
     */
    release?(threadId: string, limit: WriterExitLimit): Promise<void>;
  };
  /**
   * 磁碟上還沒有 header 的 thread（剛建、還沒落盤）在對話行程裡的設定檔與擁有者，帳號閘與 `commandRefusal` 在 {@link storedAccess} 回 `undefined` 之後問它。
   * 沒有行程、行程裡也沒有它回 `undefined`；讀不了照拋。缺席＝不是 per-thread 的前台。對話行程那一側答的是 {@link internalThreadPath} 的 `access`。
   */
  readonly threadAccessElsewhere?: (threadId: string) => Promise<StoredThreadAccess | undefined>;
  /**
   * 全域下行用這一條，不自己建（per-thread 的前台：每件都由 `front-feed.ts`
   * 從對話行程接進來）。帶了它，{@link downlinkMaxBytes} 就不管全域下行，上限照這一條建時給的。handler 收尾時照樣關它。
   */
  readonly threadFeed?: ThreadFeed;
  /**
   * 本地沒建的 thread 在不在跑（列表的 `running`），per-thread 的前台問 `front-feed.ts`。回 `undefined` 當閒著。
   */
  readonly runningElsewhere?: (threadId: string) => boolean | undefined;
  /**
   * 主對話一輪開始與結束時叫：`begin` 是 root 日誌寫下 `turn/start`，`end` 是 `turn/end` 或
   * `turn/failed`。背景子代理的輪寫在它自己的日誌，不算。thread 建好之後才開始聽，續接時補寫的收尾可能只看到 `end`。
   */
  onTurn?(threadId: string, phase: 'begin' | 'end'): void;
  /** 現在的毫秒時間，測試給固定的。省略即 `Date.now`。 */
  readonly now?: () => number;
  /**
   * 這台 server 講話的地方，選配。
   *
   * **走到它的有兩類**：回應照樣成功、不講就看不見的；回應只給碼或固定訊息、細節留給管理者的。例如：
   *
   * - 一頁歷史的位元組上限是**軟的**（單獨一輪就超標時不從輪中間切，見 `conversation-history.ts` 的 `fitBytes`）。
   * - 退回標題寫不進去：那一輪照跑；經 pump 的建構子傳下去。
   * - 模型標題寫不成：留著退回標題，同上。
   * - 拒收新 thread（{@link maxThreads}）：回應是專用錯誤碼，但管理者要在日誌看到目前數量與上限。
   * - 一條 thread 建不起來的原因與接不上的兩個根。
   *
   * 缺席就是不講，第二類的細節也就沒了；要斷言原因的測試自己接線。
   */
  warn?(message: string): void;
  /**
   * 正常狀態的一行（info 等級）：目前只有「閒置逐出：這條 thread 撤出記憶體」。
   * 把門檻調到 warn 的主機不該為每一條正常撤掉的 thread 看到一行。缺席就退回 {@link warn}（行不變），所以沒接線的測試照舊。
   */
  info?(message: string): void;
  /**
   * 一條 thread 的一輪失敗、`turn/failed` 寫進會話日誌之後叫一次，
   * 含背景子代理的失敗（`threadId` 是它的主對話，`runId` 是子代理自己的）。serve 用它在伺服器日誌記一行，讓管理者從時間或 thread
   * 對回會話日誌的那一筆與供應商的請求編號。**只有編號與失敗碼，不含訊息本文。** 缺席就不講。
   */
  onTurnFailed?(report: TurnFailedReport): void;
  /**
   * 附件儲存（`POST /threads/:id/uploads`），選配。
   *
   * **缺席就是這個組裝沒有附件儲存**（手搭的組裝、沒有 harness home 的測試）：上傳路徑回 `not_supported`，web 據這個碼把附件列藏起來。
   */
  readonly attachments?: AttachmentStore;
  /**
   * 單次上傳的位元組上限，選填；超過回 `invalid_argument`、什麼都不留。**省略就沒有上限**：位元組串流進暫存檔、不聚合，吃的是磁碟不是記憶體。
   */
  readonly maxUploadBytes?: number;
  /**
   * 嵌入版下行的撤權與稽核，選配。
   *
   * 嵌入身分（`principal.kind === 'embed'`）開的 thread 下行登記起來：一支共用的計時器每 {@link EmbedStreamGuard.intervalMs} 拿每條開線時的標頭
   * 重驗一次，驗不過就切掉那一條，已經排著還沒送出的事件也不送。開線先在稽核記 `opened`、寫好才開；收掉記 `closed`、切掉記 `cut`。
   * 嵌入身分碰到不是自己的 thread 被拒也記一筆 `access`。主機擁有者從嵌入路由開的不登記、不記。
   *
   * **缺席就是不掃、不記**（手搭的組裝、只量 wire 的測試）。`serve-run.ts` 有嵌入方時一定給。
   */
  readonly embedStreams?: EmbedStreamGuard;
  /**
   * 對話行程：拒絕嵌入身分時在回應帶 `x-nexus-embed-refused: <原因>`，
   * 由前台記 `access` 稽核、轉給客戶端前刪掉（`forwarded-principal.ts`）。對話行程沒有稽核檔，{@link embedStreams} 缺席。
   */
  readonly reportEmbedRefusals?: boolean;
}

/** {@link WireHandlerOptions.embedStreams}。 */
export interface EmbedStreamGuard {
  /** 重驗一條已開下行開線時帶的標頭：`embed/session.ts` 的 `EmbedSessionCookies.recheckOpenStream`。 */
  recheck(headers: Headers): EmbedCookieVerdict;
  /**
   * 稽核的寫入端。serve 在組好 handler 之後才打開稽核檔，所以每次用時才問；回 `undefined`（還沒打開）時嵌入身分開不了下行（500），
   * `access` 只講進 {@link WireHandlerOptions.warn}。
   */
  audit(): Pick<EmbedAudit, 'recordStream' | 'recordAccess'> | undefined;
  /** 掃描間隔（毫秒）。省略同對應表的 stat 間隔。 */
  readonly intervalMs?: number;
}

/** wire 只需要知道「這個請求是誰發的」。`LoginSessions` 滿足它。 */
export interface WireAuth {
  /** @returns 請求帶的會話代表的身分；沒有有效的會話回 `undefined`。 */
  authenticate(headers: Headers): WirePrincipal | undefined;
}

export interface WireHandler {
  handle(request: Request): Promise<Response>;
  /** 收掉所有 thread 的下行，並把每個 thread 的 agent 清乾淨。 */
  close(): Promise<void>;
}

/** {@link createWireHandler} 回的實作：多 `admit` 與掃描，其他實作 {@link WireHandler} 的替身（測試、量測）不需要有。 */
export interface IdleSweepingWireHandler extends WireHandler {
  /**
   * `handle` 與 WebSocket 升級（`wire-mux.ts`）共用的圍欄與身分：過了回 `undefined`，沒過回要回的 `Response`。
   * 嵌入的身分打 `/embed/` 以外的路徑，回的跟沒有會話是同一個 401。
   */
  admit(headers: Headers, pathname: string): Response | undefined;
  /**
   * 嵌入路由進任何路由之前的那道檢查（同 `handle` 裡的那一道）：路由在白名單上、thread 是嵌入版開的、這個身分打得開。
   * per-thread 的前台轉送前先過這一道；對話行程收到之後照樣再核一次。
   *
   * @param pathname - 去掉 `/embed` 前綴之後的路徑。
   * @returns 要回的拒絕；`undefined` 是放行。
   */
  embedRefusal(pathname: string, principal: WirePrincipal): Promise<Response | undefined>;
  /**
   * 帳號在進任何指名 thread 的路由之前的那道檢查（`accountRequestRefusal`）：那條 thread 要是這個帳號的。
   * per-thread 的前台轉送前先過這一道；對話行程收到之後照樣再核一次。不是帳號的身分一律放行。
   *
   * @param pathname - 請求的 pathname。
   * @returns 要回的拒絕；`undefined` 是放行。
   */
  accountRefusal(pathname: string, principal: WirePrincipal): Promise<Response | undefined>;
  /**
   * 前台自己回答一支指名 thread 的指令之前，補上對話行程本來會核的擁有者：還沒落盤的 thread 也問得到
   * （{@link WireHandlerOptions.threadAccessElsewhere}）。嵌入身分被拒記一筆 `access`。沒有嵌入、也不是帳號的身分一律放行。
   *
   * @param id - 指令的 envelope id。
   * @returns 要回的拒絕；`undefined` 是放行，也包括哪裡都還沒有的 thread。
   */
  commandRefusal(
    threadId: string,
    id: number | null,
    principal: WirePrincipal,
    embedded: boolean,
  ): Promise<Response | undefined>;
  /**
   * 人工更正與補標的寫者（#3950）：前台驗完權限、記完稽核之後交給它。per-thread 的前台換成轉給對話行程的那一支（`front-wire.ts`）。
   */
  readonly turnLabels: TurnLabelWriter;
  /** 一條 thread 的設定檔與擁有者（同內部路由 `access` 答的那一份）；沒有這條回 `undefined`。前台的更正路由拿它判權限。 */
  threadAccess(
    threadId: string,
  ): Promise<{ readonly profile: ThreadProfile; readonly owner?: ThreadOwner } | undefined>;
  /**
   * 掃一遍閒置的 thread 並撤掉：不閒的重新計時，閒夠久的撤，
   * 撤完才兌現。內部計時器每隔一段時間呼叫同一支；公開是為了測試用假時鐘決定性地驅動它。沒設 `idleEvictMs` 時什麼也不做。
   */
  sweepIdle(): Promise<void>;
  /**
   * 刪除會話時讓寫入方放手：停、等閒置（開著的下行不擋）、撤出，回來時這個行程握的寫租約已放。寫入方在對話行程時，那邊的租約可能還沒放，
   * 由 `ThreadDeletions` 搬檔前確認。`limit` 只管連不上對話行程時等它收完。見 `releaseThreadWriter`。
   */
  releaseWriter(threadId: string, limit: WriterExitLimit): Promise<void>;
  /**
   * 行程裡現在佔著名額的 thread 數：`threads.size + closing.size`，
   * 與 `threadFor` 檢查 {@link WireHandlerOptions.maxThreads} 用的同一個數——建構中的算、撤到一半的也算。只讀，給記憶體警告寫「現在幾條」用。
   */
  threadCount(): number;
  /** 撤到一半、還佔著名額的 thread 數（`/metrics` 的 `nexus_threads_closing`）。 */
  closingCount(): number;
  /**
   * 一條已經建好的 thread 此刻閒不閒：`idle` 照 {@link WireHandlerOptions.idleEvictMs} 列的每一條，
   * `lastActiveAt` 是最後活動時間（{@link WireHandlerOptions.now} 的時鐘）。還沒建好或正在撤回 `undefined`；{@link open} 沒先建的那條從 `open` 起算閒著。只讀，不重新計時。
   */
  idleState(
    threadId: string,
  ): { readonly idle: boolean; readonly lastActiveAt: number } | undefined;
  /**
   * 把一條落盤的 thread 建起來（對話行程收到 `bind` 時叫），建不起來就拋。
   * 有 {@link WireHandlerOptions.storedAccess} 而磁碟上還沒有的，什麼都不做，留給第一個請求照它的路由建。
   */
  open(threadId: string): Promise<void>;
  /**
   * 已經建好、活著的 thread（內容搜尋讀它們記憶體裡的日誌）。**同步、只讀 `ready`**：
   * 還在建的不算（不等它組裝），正在撤的也不算：`evictThread` 先 `ready.delete`、最後的排空在後面，撤的期間搜尋改走冷讀。冷讀到一半
   * 檔又被寫，由搜尋那一側提交前的第二次列表比 revision 重來。不改任何東西：不 flush、不建檔。
   */
  liveThreads(): readonly LiveThread[];
  /** 請一條活著的 thread 把還沒落盤的事件寫出去；不在這個行程就什麼都不做。寫不進去就拋。 */
  flushThread(threadId: string): Promise<void>;
  /** 現在有一輪在跑（或停在等人）的 thread，判準同列表的 `running`。 */
  runningThreads(): readonly string[];
  /**
   * 一份活著的會話現在的事件，子代理也算（`@` 引用用）。活不活的判法同
   * {@link liveThreads}：還在建的、正在撤的都不算。
   *
   * @param sessionId - root 是 thread id，子代理是 `<root>/<runId>`。
   * @returns 事件的副本；不活著是 `undefined`。
   */
  liveSessionEvents(sessionId: string): readonly SessionEvent[] | undefined;
  /**
   * `close()` 已經開始了沒（`/readyz` 據此回 503）。**只讀**：叫 `close()` 的那一刻同步變 `true`，不會變回來。
   */
  isClosing(): boolean;
  /**
   * 停止收會開新一輪的命令：`serve-run.ts` 的 `close()` 在立 `/readyz` 旗之後、
   * 時間窗開始之前叫一次。之後 `run.start`、`subagent.send`、以及 `slash.run` 裡會 steer 起一輪的命令回 {@link SERVER_CLOSING}
   * （HTTP 照舊 200）；`run.cancel`、`input.respond`、`queue.update`、讀取與下行照常。**不可逆、冪等**。
   * **不處理**：前一輪落定後 pump 領排隊的下一件、目標排程器續一輪——這兩條不經過上行命令，這道門擋不到。
   */
  stopAdmission(): void;
}

const JSON_MEDIA_TYPE = 'application/json';

/** 請求本文轉成依序的位元組塊，給附件儲存串流收（沒有 body 就是空的）。 */
async function* requestBodyChunks(
  body: ReadableStream<Uint8Array> | null,
): AsyncGenerator<Uint8Array> {
  if (body === null) return;
  const reader = body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * 沒有專用碼的內部失敗：原因經 `warn` 進 serve 的日誌，回傳上線的固定訊息（做法同 `threadOrError`）。
 * 這些原因多半是 Node 的 fs 錯誤，帶主機路徑，所以不逐類清洗。回傳值上線，web 會接在自己的前綴後面，所以不收句號。
 */
function withheldReason(
  warn: ((message: string) => void) | undefined,
  what: string,
  logPrefix: string,
  error: unknown,
): string {
  const reason = errorMessage(error);
  warn?.(`${logPrefix}：${reason}`);
  return `${what}，原因記在 serve 的日誌`;
}

/**
 * `skill.list` 的回應。組裝沒有清單、或清單說「沒有技能可列」回
 * `not_supported`（見 `skill-catalog-wire.ts`）；掃描本身拋了回 `unknown_error`，原因只進日誌。
 */
async function skillListResponse(
  catalog: SkillCatalog | undefined,
  id: number,
  threadId: string,
  warn: ((message: string) => void) | undefined,
): Promise<unknown> {
  const unsupported = () =>
    errorResponse(id, 'not_supported', '這個組裝沒有技能清單（沒掛 skills 那一列）');
  if (catalog === undefined) return unsupported();
  let skills: readonly SkillEntry[] | undefined;
  try {
    skills = await catalog();
  } catch (error: unknown) {
    return errorResponse(
      id,
      'unknown_error',
      withheldReason(
        warn,
        '技能清單讀不出來',
        `[技能] thread ${threadId} 的技能清單讀不出來`,
        error,
      ),
    );
  }
  if (skills === undefined) return unsupported();
  const value: SkillListResult = { skills };
  return successResponse('skill.list', id, { ok: true, value });
}

/**
 * 搜尋失敗怎麼上線。`disabled`：web 收到就退回只比標題。
 * 其餘四種在 harness 裡分得開，線上一律 `unknown_error`。`aborted` 沿用 `unknown_error`：nexus 的中止只來自請求自己的 signal。
 */
const SEARCH_ERROR_CODES: Record<ThreadSearchErrorKind, WireErrorCode> = {
  invalid: 'invalid_argument',
  disabled: 'not_supported',
  aborted: 'unknown_error',
  'index-failed': 'unknown_error',
  'persistence-failed': 'unknown_error',
  'source-conflict': 'unknown_error',
};

function clientTimeZoneOf(
  id: Parameters<typeof errorResponse>[0],
  method: string,
  raw: unknown,
): string | undefined | Response {
  if (raw === undefined) return undefined;
  const zone = typeof raw === 'string' ? canonicalClientTimeZone(raw) : undefined;
  return (
    zone ??
    json(
      errorResponse(
        id,
        'invalid_argument',
        `${method} 的 client_time_zone 要是 UTC 或 IANA 的 Area/Location 時區名（例如 Asia/Taipei）`,
      ),
    )
  );
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': `${JSON_MEDIA_TYPE}; charset=utf-8` },
  });
}

/**
 * 軌跡按需細節認的子代理編號（前景的是 `tools:<uuid>`，背景的是 `bg-<hex>`），當檔名的一段用之前先過這一關：
 * 不含路徑分隔符與點，長度有上限。**不只認背景的**——軌跡投影連前景子代理也展開了。
 */
const SUBAGENT_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;

/** 一頁歷史的三個查詢參數（root 的與背景子代理的共用）；不是整數就回現成的 `invalid_argument` 回應。 */
function historyQueryOf(search: URLSearchParams): ThreadHistoryQuery | Response {
  const query: ThreadHistoryQuery = {};
  for (const key of ['maxMessages', 'beforeSeq', 'throughSeq'] as const) {
    const raw = search.get(key);
    if (raw === null) continue;
    const value = Number(raw);
    if (raw.trim() === '' || !Number.isSafeInteger(value)) {
      return json(
        errorResponse(null, 'invalid_argument', `${key} 不是整數：${JSON.stringify(raw)}`),
      );
    }
    (query as Record<string, number>)[key] = value;
  }
  return query;
}

/**
 * 對話行程給前台的內部路由：`activity` 用 GET 問還有什麼在跑，`access` 用 GET 問設定檔與擁有者，`stop` 用 POST 請它停，
 * `plugins` 用 GET 問這條 thread 綁著哪幾列（{@link WireHandlerOptions.liveBindings}），
 * `turn-failures` 用 GET 接這個行程的回合失敗（{@link WireHandlerOptions.turnFailures}），
 * `plugin-failures` 用 GET 接這個行程發現的掛不上的列、用 POST 回條（{@link WireHandlerOptions.pluginFailures}），
 * `fork-seed` 用 POST 交出分叉子 thread 的 seed，`fork-adopt` 用 POST 照 seed 建子 thread（`forkSeedRoute`／`forkAdoptRoute`），
 * `flush` 用 POST 請它把還沒落盤的事件寫出去（見 `flushRoute`）。
 */
export function internalThreadPath(
  threadId: string,
  action:
    | 'activity'
    | 'access'
    | 'stop'
    | 'plugins'
    | 'turn-failures'
    | 'plugin-failures'
    | 'fork-seed'
    | 'fork-adopt'
    | 'flush'
    | 'release'
    | 'label-correct'
    | 'label-backfill',
): string {
  return `/internal/threads/${encodeURIComponent(threadId)}/${action}`;
}

/**
 * 這個請求的本文要怎麼讀：
 * `buffered` 先收完整份、有總量上限（JSON 路由）；`streaming` 不聚合、不受那個上限管，由路由自己負責落地與取消。
 * 只有上傳是 `streaming`——位元組不是 JSON，不該為了它在行程裡先留一份整檔。
 *
 * @param method - HTTP 方法。
 * @param pathname - 請求路徑（不含 query）。
 */
export function wireRequestBodyMode(method: string, pathname: string): 'buffered' | 'streaming' {
  if (method !== 'POST') return 'buffered';
  try {
    return parsePath(pathname)?.kind === 'upload' ? 'streaming' : 'buffered';
  } catch {
    // `decodeURIComponent` 遇到壞的百分號編碼會拋；那個請求之後會被當成 404，本文照 buffered 收。
    return 'buffered';
  }
}

const NUMERIC = /^\d+$/;

/** 查詢字串裡的一個非負整數座標。 */
function coordinate(value: string | null): number | undefined {
  return value !== null && NUMERIC.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : undefined;
}

/** `changes` 兩條路由的回應：錯誤協定是純文字加 HTTP status；成功是 JSON。一律不快取。 */
function changesResponse(body: unknown, status = 200): Response {
  return status === 200
    ? new Response(JSON.stringify(body), {
        status,
        headers: {
          'content-type': `${JSON_MEDIA_TYPE}; charset=utf-8`,
          'cache-control': 'no-store',
        },
      })
    : new Response(String(body), { status, headers: { 'cache-control': 'no-store' } });
}

/**
 * 一個拒絕的理由對到命令通道上的哪個碼。
 *
 * **值域是 wire 的 {@link DeliverableRefusalCode}**：寫一個 wire 沒有的字串當場編不過，而 wire 的碼清單是網頁分畫面的依據。
 * `bad-request` 不在裡面：參數本身不合格算閘道層的錯，回協定錯誤 `invalid_argument`，見 {@link deliverableFailure}。
 */
const DELIVERABLE_REFUSAL_CODE: Readonly<
  Record<Exclude<DeliverableRefusal, 'bad-request'>, DeliverableRefusalCode>
> = {
  'no-anchor': 'deliverable_no_anchor',
  'not-found': 'deliverable_not_found',
  'not-regular-file': 'deliverable_not_regular_file',
  'too-large': 'deliverable_too_large',
  'not-text': 'deliverable_not_text',
};

/**
 * 命令通道上的交付檔拒絕：業務上的拒絕是成功回應裡的 `{ ok: false, error: { code, … } }`（同回饋那幾支），
 * 參數不合格是協定錯誤 `invalid_argument`。
 */
function deliverableFailure(
  method: typeof DELIVERABLE_READ_METHOD | typeof DELIVERABLE_READ_BYTES_METHOD,
  id: number,
  refused: {
    readonly reason: DeliverableRefusal;
    readonly message: string;
    readonly maxBytes?: number;
  },
): Response {
  if (refused.reason === 'bad-request') {
    return json(errorResponse(id, 'invalid_argument', refused.message));
  }
  const code = DELIVERABLE_REFUSAL_CODE[refused.reason];
  const error: DeliverableReadError =
    code === 'deliverable_too_large'
      ? // 每個 `too-large` 的產生處都帶上限（頁、窗口、整檔三處由 `deliverable-files.test.ts` 釘住，整檔讀的當下長大那一處用同一個數字）；沒帶是那邊漏了，不是這裡編一個。
        { code, message: refused.message, maxBytes: refused.maxBytes ?? null }
      : { code, message: refused.message };
  return json(successResponse(method, id, { ok: false, error }));
}

function requestedChannels(body: EventStreamRequest): readonly WireChannel[] | undefined {
  const { channels } = body;
  if (!Array.isArray(channels) || channels.length === 0 || !channels.every(isWireChannel)) {
    return undefined;
  }
  return channels;
}

/** {@link admitAttachmentsCore} 的結果。收下時附帶「放回收據」：命令沒成功時使用。 */
type AdmitOutcome =
  | {
      readonly kind: 'admitted';
      readonly attachments: readonly AttachmentRef[];
      readonly restore: () => void;
    }
  | { readonly kind: 'rejected'; readonly code: WireErrorCode; readonly message: string };

/**
 * `run.start` 的 `attachments` 逐件驗形狀。
 *
 * @returns 合格的陣列，或一句講哪一件不對的話。
 */
function promptAttachmentsOf(raw: readonly unknown[]): readonly PromptAttachment[] | string {
  const shaped: PromptAttachment[] = [];
  for (const [index, item] of raw.entries()) {
    const entry = item as Record<string, unknown> | null;
    const where = `attachments[${String(index)}]`;
    if (entry === null || typeof entry !== 'object') return `${where} 要是物件`;
    if (entry['type'] === 'file') {
      if (typeof entry['receiptId'] !== 'string' || entry['receiptId'] === '') {
        return `${where} 是檔案，要帶 receiptId`;
      }
      shaped.push({ type: 'file', receiptId: entry['receiptId'] });
    } else if (entry['type'] === 'image') {
      if (typeof entry['mediaType'] !== 'string' || typeof entry['data'] !== 'string') {
        return `${where} 是圖片，要帶 mediaType 與 data（base64）`;
      }
      if (entry['name'] !== undefined && typeof entry['name'] !== 'string') {
        return `${where} 的 name 要是字串`;
      }
      shaped.push({
        type: 'image',
        mediaType: entry['mediaType'] as ImageMediaType,
        data: entry['data'],
        ...(entry['name'] === undefined ? {} : { name: entry['name'] }),
      });
    } else {
      return `${where} 的 type 要是 file 或 image`;
    }
  }
  const receiptIds = shaped.flatMap((attachment) =>
    attachment.type === 'file' ? [attachment.receiptId] : [],
  );
  if (new Set(receiptIds).size !== receiptIds.length) return '同一份收據不能在一句話裡用兩次';
  return shaped;
}

/**
 * wire 要的那一面。`imageSupport` 選填：只做型錄與選擇的替身不必實作，沒有就不做收圖檢查（同沒宣告）。`nextContextWindow` 同理：
 * 沒有就是取不到窗口，引用的預算退回 64 KiB（`session-reference-budget.ts`）。
 */
type ThreadModelSelection = Pick<ModelSelectionHost, 'catalog' | 'state' | 'select'> &
  Partial<Pick<ModelSelectionHost, 'imageSupport' | 'nextContextWindow'>>;

/**
 * 一條 thread 在這台 server 上的全部狀態。
 *
 * 命令執行器**一條 thread 一個**，跟 CLI 的「一個 REPL 一個」是同一條規則：同一份日誌上的
 * `command/run` 與 `command/done` 不交錯。
 */
interface ThreadState {
  readonly pump: ThreadPump;
  readonly commands: Pick<CommandRegistrationPoint, 'find' | 'list'>;
  readonly executor: CommandExecutor;
  readonly feedback: FeedbackService | undefined;
  readonly workspaceChanges: WorkspaceChanges | undefined;
  readonly permissionPresets: { catalog(): PermissionCatalog } | undefined;
  readonly subagentKinds: readonly SubagentKind[] | undefined;
  /** 見 {@link ThreadAgent.delegationTool}。 */
  readonly delegationTool: DelegationToolName | undefined;
  /** 見 {@link ThreadAgent.profile}。 */
  readonly profile: ThreadProfile;
  /** 見 {@link ThreadAgent.owner}。 */
  readonly owner: ThreadOwner | undefined;
  /** 見 {@link ThreadAgent.hostTools}。 */
  readonly hostTools: HostToolsSlot | undefined;
  /** 見 {@link ThreadAgent.skillCatalog}。 */
  readonly skillCatalog: SkillCatalog | undefined;
  readonly modelSelection: ThreadModelSelection | undefined;
  /**
   * 接回來那批事件的長度；沒續接就是 0。
   *
   * **它是一條分界線**：`seq < storedCount` 的事件是上一個行程寫的，所以這個行程手上的
   * {@link workspaceRoot} 不會自動是它們的錨——准不准拿它當錨，由
   * {@link resumedWorkspaceRoot} 在不在決定
   * （判準與證明見 `locateAt` 的檔頭）。
   */
  readonly storedCount: number;
  /** root 那一份檔的 header，見 {@link ThreadAgent.attachPersistence}；沒開落盤是 `undefined`。 */
  readonly storedHeader: () => StoredSessionHeader | undefined;
  readonly flushPending: () => Promise<void>;
  /** 這一次組裝的工作區根，沒給 `--workspace` 就是 `undefined`。見 {@link ThreadAgent.workspaceRoot}。 */
  readonly workspaceRoot: string | undefined;
  /**
   * 接回來那份 header 記的工作區根，沒續接或沒記就是 `undefined`。
   * 見 {@link ThreadAgent.resumedWorkspaceRoot}。
   */
  readonly resumedWorkspaceRoot: string | undefined;
  /**
   * `@` 引用的列檔索引，**沒給 `--workspace` 就是
   * `undefined`**，那時列檔回「不提供」、不碰磁碟。
   *
   * **一條 thread 一份，只聽 root 日誌的 `tool/result`**：子代理寫的檔，要等父那顆
   * `task` 的 `tool/result` 落在 root 日誌上才過期。
   */
  readonly fileSearch: WorkspaceFileSearch | undefined;
  /** 對單一背景子代理傳話、單獨停的控制面。這份組裝沒有背景派出就沒有。 */
  readonly background: BackgroundSubagentControl | undefined;
  /**
   * 有沒有一次 `slash.run` 還沒回來。
   *
   * **HTTP handler 本身沒有序列性**：`handle()` 是一次請求一次呼叫，兩個分頁同時打
   * `slash.run` 會同時走到同一個執行器上，兩次執行會在日誌裡交錯
   * （見 `createCommandExecutor` 的檔頭）。REPL 的序列性是 readline 白送的，這條線沒有，
   * 所以在這裡明著擋。
   */
  slashInFlight: boolean;
  /**
   * 正在收的 `run.start`，依客戶端的請求編號（`request_id`）：
   * 值是那一件進了佇列之後的 `run_id`，沒進（被擋下）就是 `undefined`。
   *
   * **為什麼要有**：收一句話中間有 `await`（附件的收據與圖），編號要等 `pump.submit` 之後才查得到。重送若在這一段裡到達，
   * 查佇列與日誌都還查不到，就會再排一次——這張表讓第二個請求等第一個落定再決定。
   */
  readonly promptRequestsInFlight: Map<string, Promise<string | undefined>>;
  /**
   * 最後一次活動的毫秒時間（閒置逐出的計時起點）。
   * 請求進出、下行掛上與放掉、pump 狀態變動時更新；逐出掃描看到不閒時也更新。
   */
  lastActiveAt: number;
  /** LLM 標題或每輪標籤有一次產生排上或在飛（兩個都沒接就是假）。閒置逐出的判準之一。 */
  readonly titleBusy: () => boolean;
  /** 每輪標籤；沒接（`attachTurnLabels` 缺席）是 `undefined`。人工更正不靠它，補標靠它。 */
  readonly turnLabels: TurnLabelAttachment | undefined;
  /** 目標 active 且 armed（續行授權只在行程記憶體裡，撤掉就沒了）。沒接續行排程器就是假。 */
  readonly goalArmed: () => boolean;
  /** 人改目標的把手（`goal.pause`）；沒有 goal 域的組裝是 `undefined`。不依賴續行排程器。 */
  readonly goalControl: Pick<GoalDriverPort, 'goal' | 'pause'> | undefined;
  /**
   * 收尾。**每一步各自接住自己的錯、繼續收下一步**（落盤失敗不擋 agent 的 `dispose`，前一步失敗也不跳過落盤），
   * 全部收完之後有錯才拒絕：只有一步失敗就丟那一步（`Error('<步驟>收尾失敗', { cause })`），兩步以上才是 `AggregateError`，message 嵌入 thread id 與每一步的原因鏈。
   */
  dispose(): Promise<void>;
  /** 閒置逐出用的收尾：同 {@link dispose} 的順序，但錯誤即時回報給 `report`、promise 不拒絕。 */
  evict(report: (error: unknown) => void): Promise<void>;
}

/** 這張表以型別窮舉 `WireFeedbackRating`：聯集多一種評價，這裡不補就編不過，不會悄悄被擋在門外。 */
const RATINGS: Readonly<Record<WireFeedbackRating, true>> = { positive: true, negative: true };

function isRating(value: unknown): value is WireFeedbackRating {
  return typeof value === 'string' && Object.hasOwn(RATINGS, value);
}

function isCategory(value: unknown): value is FeedbackCategory {
  return typeof value === 'string' && (FEEDBACK_CATEGORIES as readonly string[]).includes(value);
}

/** 選填的一格：缺席、或合乎 `check` 的值。 */
function optional(value: unknown, check: (candidate: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

const isString = (value: unknown): value is string => typeof value === 'string';

/**
 * 嵌入版下行的外層：每交出一顆之前先看 `cut`，切了就結束，連已經從 pump 拿到、還沒交出去的那一顆也不交。
 * 結束（交完、切掉、被放掉）時叫一次 `onEnd`；產生器從沒被拉過就被放掉時不會叫，呼叫端另外接請求的中止。
 */
async function* untilCut<T>(
  events: AsyncGenerator<T, void, undefined>,
  cut: AbortSignal,
  onEnd: () => void,
): AsyncGenerator<T, void, undefined> {
  try {
    for await (const event of events) {
      if (cut.aborted) return;
      yield event;
    }
  } finally {
    onEnd();
  }
}

/** 嵌入版打得到的路由種類（`embed/profile.ts` 的 `EMBED_ROUTE_KINDS`）。 */
function isEmbedAccessRoute(kind: string): kind is EmbedAccessRoute {
  return EMBED_ROUTE_KINDS.has(kind);
}

function auditIdentity(principal: EmbedPrincipal): EmbedAuditIdentity {
  return {
    embedder: principal.embedder,
    subject: principal.subject,
    userId: principal.userId,
    sessionIdSha256: principal.sessionIdSha256,
  };
}

/** 嵌入身分碰到不是自己的嵌入版 thread：訊息不講擁有者是誰。 */
function notOwned(id: number | null, threadId: string): Response {
  return json(
    errorResponse(
      id,
      THREAD_NOT_OWNED,
      `thread "${threadId}" 不是這位使用者開的，嵌入的對話框不能接手它；請開一條新對話`,
    ),
  );
}

/** pump 讀被 `@` 的會話時照這條 thread 的擁有者濾（`referenceVisibleTo`）。 */
function scopedReferenceReader(
  reader: SessionReferenceReader | undefined,
  owner: ThreadOwner | undefined,
): SessionReferenceReader | undefined {
  if (reader === undefined) return undefined;
  const visible = referenceVisibleTo(owner);
  return { read: (sessionId, signal) => reader.read(sessionId, signal, visible) };
}

/** 帳號碰到不是自己的 thread（別人開的、嵌入版開的、舊的而自己不是開發者管理員）：不說那條是誰的，也不說它存不存在。 */
function accountNotOwned(id: number | null, threadId: string): Response {
  return json(
    errorResponse(id, THREAD_NOT_OWNED, `thread "${threadId}" 不是這個帳號開的，打不開它`),
  );
}

/** 嵌入連線碰到不是嵌入版開的 thread。 */
function notEmbedded(id: number | null, threadId: string): Response {
  return json(
    errorResponse(
      id,
      THREAD_NOT_EMBEDDED,
      `thread "${threadId}" 不是從嵌入的對話框開的，嵌入的對話框不能接手它；請開一條新對話`,
    ),
  );
}

/**
 * 嵌入版的 thread 收到的命令：不管是哪一條連線送的，`/` 與 `@` 都沒有。
 *
 * @returns 要回的回應；`undefined` 是照常往下走。
 */
function embedThreadCommand(method: string, id: number, body: unknown): Response | undefined {
  if (method === 'slash.list') {
    const value: SlashListResult = { commands: [] };
    return json(successResponse('slash.list', id, { ok: true, value }));
  }
  if (method === 'skill.list') {
    const value: SkillListResult = { skills: [] };
    return json(successResponse('skill.list', id, { ok: true, value }));
  }
  if (method === 'slash.run') {
    return json(errorResponse(id, 'not_supported', '嵌入的對話框不支援斜線命令'));
  }
  if (
    method === 'run.start' &&
    (body as { params?: { mention?: unknown } }).params?.mention !== undefined
  ) {
    return json(errorResponse(id, 'not_supported', '嵌入的對話框不能點名子代理'));
  }
  return undefined;
}

/**
 * `run.start` 的 `context`：省略＝沒有；只有嵌入版開的 thread 收，其餘回 `not_supported`。`label` 要是不全是空白的字串、
 * 不超過 {@link PAGE_CONTEXT_LABEL_MAX} 個字，`context` 也只准有 `label` 一格；不合就整句拒，不截：截掉的名字可能剛好指到另一台設備。
 */
function pageContextOf(
  id: number,
  profile: ThreadProfile,
  raw: unknown,
): PageContextRef | undefined | Response {
  if (raw === undefined) return undefined;
  if (profile !== 'embed') {
    return json(errorResponse(id, 'not_supported', '只有嵌入的對話框能附畫面情境'));
  }
  const label = (raw as { label?: unknown } | null)?.label;
  const keys = raw !== null && typeof raw === 'object' ? Object.keys(raw) : [];
  if (
    typeof label !== 'string' ||
    label.trim() === '' ||
    [...label].length > PAGE_CONTEXT_LABEL_MAX ||
    keys.length !== 1
  ) {
    return json(
      errorResponse(
        id,
        'invalid_argument',
        `run.start 的 context 要是 { label }，label 為非空字串、最多 ${PAGE_CONTEXT_LABEL_MAX} 個字`,
      ),
    );
  }
  return { label };
}

/**
 * `run.start` 的 `host_tools`：省略＝這句話沒有宿主頁工具；沒有插槽的 thread（不是嵌入版）回 `not_supported`，
 * 超過上限或形狀不合回 `invalid_argument`，不截。
 */
function hostToolsOf(
  id: number,
  slot: HostToolsSlot | undefined,
  raw: unknown,
): readonly HostToolDeclaration[] | undefined | Response {
  if (raw === undefined) return undefined;
  if (slot === undefined) {
    return json(errorResponse(id, 'not_supported', '只有嵌入的對話框能宣告宿主頁工具'));
  }
  const problem = hostToolsDeclarationProblem(raw);
  if (problem !== undefined) return json(errorResponse(id, 'invalid_argument', problem));
  return raw as readonly HostToolDeclaration[];
}

/**
 * `run.start` 的 `mention`：省略＝沒點名；有值就要形狀合格、名字在這個組裝的子代理清單上。
 * 沒有清單的組裝（手搭的）回 `not_supported`，同 `subagent.list`。組裝給了委派工具時，收下的點名蓋上它；
 * 日誌記這一格，live 與重放照它組同一段提示。
 */
function mentionOf(
  id: number,
  kinds: readonly SubagentKind[] | undefined,
  tool: DelegationToolName | undefined,
  raw: unknown,
): SubagentMentionRef | undefined | Response {
  if (raw === undefined) return undefined;
  if (kinds === undefined) {
    return json(errorResponse(id, 'not_supported', '這個組裝沒有可點名的子代理清單'));
  }
  if (!isSubagentMention(raw)) {
    return json(
      errorResponse(
        id,
        'invalid_argument',
        'run.start 的 mention 要是 { kind: "subagent", name }，name 為非空字串',
      ),
    );
  }
  if (!kinds.some((kind) => kind.name === raw.name)) {
    const known = kinds.map((kind) => kind.name).join('、');
    return json(
      errorResponse(
        id,
        'invalid_argument',
        `沒有叫 "${raw.name}" 的子代理可以點名（可點名的有：${known}）`,
      ),
    );
  }
  return { kind: 'subagent', name: raw.name, ...(tool !== undefined && { tool }) };
}

/**
 * `model.catalog`／`model.select`。業務失敗（選不上）走成功回應的 `ok: false`，`ErrorResponse` 只給「這條線收不了」。
 *
 * 型錄沒有那顆、或帶了沒宣告的強度，在記進日誌之前就拒，選擇不變。
 */
function modelResponse(
  selection: ThreadState['modelSelection'],
  id: number,
  method: ModelMethod,
  body: unknown,
): unknown {
  if (selection === undefined) {
    return errorResponse(id, 'not_supported', '這個組裝沒有每會話的模型選擇（沒帶 --live）');
  }
  if (method === 'model.catalog') {
    return successResponse('model.catalog', id, {
      ok: true,
      value: { catalog: selection.catalog(), selection: selection.state() },
    });
  }
  const params = (body as { params?: unknown }).params;
  const p =
    typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
  if (
    typeof p.modelId !== 'string' ||
    p.modelId.length === 0 ||
    !(p.reasoningEffort === undefined || typeof p.reasoningEffort === 'string')
  ) {
    return errorResponse(
      id,
      'invalid_argument',
      'model.select 的 modelId 要是非空字串、reasoningEffort 要是字串',
    );
  }
  try {
    return successResponse('model.select', id, {
      ...selection.select({
        modelId: p.modelId,
        ...(typeof p.reasoningEffort === 'string' && { reasoningEffort: p.reasoningEffort }),
      }),
    });
  } catch (error) {
    return errorResponse(id, 'invalid_argument', errorMessage(error));
  }
}

/** `GoalError` 的 `code`，不 import plugin 的類別（harness 不該依賴插件套件的內部型別）。 */
function goalErrorCode(error: unknown): string | undefined {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('GOAL_') ? code : undefined;
}

/**
 * `goal.pause`。契約見 `@nexus/wire` 的 `GOAL_PAUSE_METHOD`。
 *
 * 暫停本身是目標服務的 compare-and-set（`GOAL_STALE_REVISION`），這裡只把可預期的拒絕翻成線上的業務失敗；不認得的錯誤照拋。
 * **中止飛行中的那一輪不在這裡做**：服務一寫 `goal/change{pause}`，pump 在日誌訂閱上看見、判斷是人下的就收掉這一輪，
 * 所以斜線命令與這一支兩條入口效果一樣。
 */
function goalResponse(
  driver: Pick<GoalDriverPort, 'goal' | 'pause'> | undefined,
  id: number,
  body: unknown,
): unknown {
  if (driver === undefined) {
    return errorResponse(
      id,
      'not_supported',
      '這個組裝沒有掛目標（@nexus/plugin-goal），不能暫停目標',
    );
  }
  const params = (body as { params?: unknown }).params as
    { goalId?: unknown; revision?: unknown } | null | undefined;
  if (
    typeof params?.goalId !== 'string' ||
    params.goalId.length === 0 ||
    typeof params.revision !== 'number' ||
    !Number.isInteger(params.revision)
  ) {
    return errorResponse(id, 'invalid_argument', 'goal.pause 要 goalId（字串）與 revision（整數）');
  }
  const stateOf = (goal: GoalPauseState): GoalPauseState => ({
    id: goal.id,
    revision: goal.revision,
    phase: goal.phase,
  });
  try {
    // 線上的 id 是字串；`GoalId` 是品牌型別，服務自己拿它跟目前那份比，對不上就是 `GOAL_STALE_REVISION`。
    driver.pause({ id: params.goalId as GoalId, revision: params.revision });
  } catch (error) {
    const code = goalErrorCode(error);
    const current = driver.goal();
    if (code === 'GOAL_NOT_FOUND') {
      return successResponse('goal.pause', id, { ok: false, error: { code: 'goal_not_found' } });
    }
    if (code === 'GOAL_STALE_REVISION' && current !== undefined) {
      return successResponse('goal.pause', id, {
        ok: false,
        error: { code: 'goal_stale', current: stateOf(current) },
      });
    }
    if (code === 'GOAL_INVALID_TRANSITION' && current !== undefined) {
      return successResponse('goal.pause', id, {
        ok: false,
        error: { code: 'goal_not_active', phase: current.phase },
      });
    }
    throw error;
  }
  const after = driver.goal();
  /* v8 ignore next -- 剛暫停成功就一定有目前的目標 */
  if (after === undefined)
    return successResponse('goal.pause', id, { ok: false, error: { code: 'goal_not_found' } });
  return successResponse('goal.pause', id, { ok: true, value: { goal: stateOf(after) } });
}

/**
 * 評分服務拋出來的錯怎麼回。三種：
 *
 * - 沒掛落盤（`FeedbackDurabilityUnavailableError`）：`not_supported`，訊息原樣。
 * - 日誌裡的評分事件壞了（`FeedbackLogCorruptionError`）：`unknown_error`，「評分紀錄壞了：…」。訊息只有事件序號與欄位規則，不帶路徑，所以上線。
 * - 其餘（落盤確認被拒、寫不進去）：寫入那兩個方法回 `unknown_error`，「評分沒存成，原因記在 serve 的日誌」，同改名那一條的寫法；讀與評語不在這一類，原樣往外拋。
 */
function feedbackFailure(
  id: number,
  error: unknown,
  writing: boolean,
  threadId: string,
  warn: ((message: string) => void) | undefined,
): unknown {
  if (error instanceof FeedbackDurabilityUnavailableError) {
    return errorResponse(id, 'not_supported', error.message);
  }
  if (error instanceof FeedbackLogCorruptionError) {
    return errorResponse(id, 'unknown_error', `評分紀錄壞了：${error.message}`);
  }
  if (!writing) throw error;
  return errorResponse(
    id,
    'unknown_error',
    withheldReason(warn, '評分沒存成', `[回饋] thread ${threadId} 的評分沒存成`, error),
  );
}

/**
 * 四個回饋 method 的回應。
 *
 * **參數在這裡驗**：這是線的邊界，瀏覽器送什麼都可能。規則本身（備註、版本、目標是不是 root 日誌裡的一則
 * 回覆）歸 `@nexus/plugin-feedback`，這裡原樣交過去：瀏覽器指名的訊息 id 就是日誌記的那個，沒有要換的。
 * 子代理的回覆在它自己那一份日誌裡，這裡交的是 root 那一份，所以評不到。
 */
async function feedbackResponse(
  thread: ThreadState | undefined,
  id: number,
  method: FeedbackMethod,
  body: unknown,
  threadId: string,
  warn: ((message: string) => void) | undefined,
): Promise<unknown> {
  const service = thread?.feedback;
  if (thread !== undefined && service === undefined) {
    return errorResponse(id, 'not_supported', '這個組裝沒有掛回饋（@nexus/plugin-feedback）');
  }
  const params = (body as { params?: unknown }).params;
  if (typeof params !== 'object' || params === null) {
    return errorResponse(id, 'invalid_argument', `${method} 缺 params`);
  }
  const p = params as Record<string, unknown>;
  const threadNotOpened = { ok: false, error: { code: 'target_not_found' } } as const;

  if (method === 'feedback.record') {
    if (!optional(p.text, isString) || !optional(p.category, isCategory)) {
      return errorResponse(
        id,
        'invalid_argument',
        'feedback.record 的 text 要是字串、category 要是七類之一',
      );
    }
    if (thread === undefined || service === undefined) {
      return successResponse('feedback.record', id, threadNotOpened);
    }
    const result = await service.record(thread.pump.sessionLog, {
      ...(typeof p.text === 'string' && { text: p.text }),
      ...(isCategory(p.category) && { category: p.category }),
    });
    return successResponse('feedback.record', id, { ...result });
  }

  if (method === 'feedback.list') {
    if (thread === undefined || service === undefined) {
      return successResponse('feedback.list', id, threadNotOpened);
    }
    try {
      return successResponse('feedback.list', id, {
        ...(await service.list(thread.pump.sessionLog)),
      });
    } catch (error) {
      return feedbackFailure(id, error, false, threadId, warn);
    }
  }

  if (typeof p.messageId !== 'string' || p.messageId.length === 0) {
    return errorResponse(id, 'invalid_argument', `${method} 缺 messageId`);
  }
  const messageId = p.messageId;
  const notFound = { ok: false, error: { code: 'target_not_found', messageId } } as const;

  if (method === 'feedback.delete') {
    if (typeof p.ifVersion !== 'string') {
      return errorResponse(id, 'invalid_argument', 'feedback.delete 缺 ifVersion');
    }
    if (thread === undefined || service === undefined)
      return successResponse('feedback.delete', id, notFound);
    try {
      return successResponse('feedback.delete', id, {
        ...(await service.delete(thread.pump.sessionLog, { messageId, ifVersion: p.ifVersion })),
      });
    } catch (error) {
      return feedbackFailure(id, error, true, threadId, warn);
    }
  }

  if (
    !isRating(p.rating) ||
    !optional(p.note, isString) ||
    !optional(p.category, isCategory) ||
    !(p.ifVersion === null || typeof p.ifVersion === 'string')
  ) {
    return errorResponse(
      id,
      'invalid_argument',
      'feedback.put 要 rating（positive／negative）、ifVersion（字串或 null），note 與 category 選填',
    );
  }
  if (thread === undefined || service === undefined)
    return successResponse('feedback.put', id, notFound);
  try {
    const result = await service.put(thread.pump.sessionLog, {
      messageId,
      rating: p.rating,
      ...(typeof p.note === 'string' && { note: p.note }),
      ...(isCategory(p.category) && { category: p.category }),
      ifVersion: p.ifVersion,
    });
    return successResponse('feedback.put', id, { ...result });
  } catch (error) {
    return feedbackFailure(id, error, true, threadId, warn);
  }
}

/** 對話行程只放 {@link WireHandlerOptions.boundThread} 那一條，這條不是。回 `thread_not_bound`。 */
export class ThreadNotBoundError extends Error {
  constructor(threadId: string, bound: string | undefined) {
    super(
      bound === undefined
        ? `這個對話行程還沒綁上 thread，不收 "${threadId}"。`
        : `這個對話行程只放 thread "${bound}"，不收 "${threadId}"。`,
    );
    this.name = 'ThreadNotBoundError';
  }
}

/**
 * 這條會話正在刪除或已刪除：`threadFor` 在組裝之前拋它，不建任何資源；`threadFailure` 把它回成 `thread_deleted`。
 * 寬限期內可以復原，那是另一條路，不是這裡的事。
 */
export class ThreadDeletedError extends Error {
  readonly reason: 'deleting' | 'deleted';
  constructor(threadId: string, reason: 'deleting' | 'deleted') {
    super(
      `thread "${threadId}" ${reason === 'deleting' ? '正在刪除' : '已刪除'}，不能再開啟（寬限期內可以復原）`,
    );
    this.name = 'ThreadDeletedError';
    this.reason = reason;
  }
}

/** 刪除時等寫入方閒置的上限（毫秒）；超過就拋，不硬撤。 */
const RELEASE_IDLE_WAIT_MS = 30_000;

/** 兩份 id 清單一樣：順序也算（釘選的順序是最近釘的在前）。 */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * `ThreadDeletionError` 的代碼翻成那支方法的業務失敗回應。寬限期過了與原處已有同 id 是
 * 兩碼，畫面分得出來。翻不到的（讀不動、寫不進）回 `undefined`，由呼叫端當成 `unknown_error`。
 */
function deletionFailure(
  method: 'thread.delete' | 'thread.restore',
  id: number,
  code: ThreadDeletionErrorCode,
): CommandResponse<'thread.delete' | 'thread.restore'> | undefined {
  if (method === 'thread.delete') {
    const known: ThreadDeleteError['code'] | undefined =
      code === 'not_found'
        ? 'thread_not_found'
        : code === 'busy'
          ? 'thread_busy'
          : code === 'already_deleted'
            ? THREAD_DELETED
            : undefined;
    return known === undefined
      ? undefined
      : successResponse(method, id, { ok: false, error: { code: known } });
  }
  const known: ThreadRestoreError['code'] | undefined =
    code === 'not_deleted'
      ? 'thread_not_deleted'
      : code === 'busy'
        ? 'thread_busy'
        : code === 'expired'
          ? 'restore_expired'
          : code === 'conflict'
            ? 'restore_conflict'
            : undefined;
  return known === undefined
    ? undefined
    : successResponse(method, id, { ok: false, error: { code: known } });
}

/**
 * 行程裡的 thread 數到了 {@link WireHandlerOptions.maxThreads}，這一條新 thread 沒建。
 *
 * 只有 `threadFor` 拋；上線時經 `threadFailure` 回 `thread_at_capacity`（`open` 直接叫 `threadFor`，失敗由它的呼叫端接）。
 * **message 是給管理者看的，寫出上限與下一步**：沒設閒置逐出時名額不會自己回來——要放寬就調高 `thread-capacity` 那一列的 `maxThreads`，要釋放就重啟
 * serve；設了 `idleEvictAfterMs` 就等閒置的 thread 被撤掉、名額自己回來。
 */
export class ThreadCapacityError extends Error {
  constructor(
    /** 拒收那一刻行程裡的 thread 數（含建構中的）。 */
    readonly current: number,
    /** 設定的上限。 */
    readonly limit: number,
    /** 有設閒置逐出（`idleEvictAfterMs`）的話，管理者設的閒置毫秒數；沒設就是 `undefined`。 */
    readonly idleEvictMs?: number,
  ) {
    super(
      `這台 server 的 thread 數已到上限（${String(current)}／${String(limit)}），這條新 thread 沒有建。` +
        (idleEvictMs === undefined
          ? '已經開著的 thread 照常；名額不會自己釋放——重啟 serve 才會清空，或請管理者調高 thread-capacity 那一列的 maxThreads 後重啟。'
          : `已經開著的 thread 照常；閒置超過 ${String(Math.round(idleEvictMs / 1000))} 秒的 thread 會被自動撤掉並釋放名額，稍後再試；` +
            '或請管理者調高 thread-capacity 那一列的 maxThreads（或調短 idleEvictAfterMs）後重啟。'),
    );
    this.name = 'ThreadCapacityError';
  }
}

/**
 * 這個 id 是子代理的會話，不能當一條 thread 開。
 *
 * 由 serve 的 `createAgent` 在**碰日誌之前**拋（冷讀 header，`isSubagentSessionHeader`），只有 `threadOrError` 接，回
 * `thread_is_subagent`。message 寫明原因與下一步：要對子代理說話，從它的主對話用 `subagent.send`。
 */
export class SubagentSessionError extends Error {
  constructor(
    /** 被當成 thread 送來的會話 id。 */
    readonly threadId: string,
  ) {
    super(
      `"${threadId}" 是子代理的會話，不能當一條 thread 開；要對它說話，請從它的主對話用 subagent.send。`,
    );
    this.name = 'SubagentSessionError';
  }
}

/**
 * 一條 thread 讀不了或建不起來是一時的：名額滿、別的寫入者握著、日誌的額度正被別條佔滿，還有剛好在刪除（可能退回來，刪成了由呼叫端再查在不在）。其餘（工作區搬過、日誌壞了或太大……）不改設定、不修檔就一直開不了。
 */
function mayOpenLater(error: unknown): boolean {
  return (
    error instanceof ThreadCapacityError ||
    error instanceof ThreadDeletedError ||
    error instanceof SessionAlreadyOwnedError ||
    (error instanceof SessionLogTooLargeError && error.reason === 'busy')
  );
}

/** 收尾中拒收時的 message。給管理者與接 wire 的人看，使用者看到的文案由客戶端認碼決定（見 `SERVER_CLOSING`）。 */
const SERVER_CLOSING_MESSAGE =
  'serve 正在收尾，這個請求沒有處理；等它重新起來再送一次（run.start 帶同一個 request_id）。';

/**
 * 上行命令的 `params` 精確檢查。回 `undefined` 表示通過。
 *
 * - **有給 `params` 就要是物件**：`null`、陣列、字串、數字一律 `invalid_argument`。
 *   **省略 `params` 照收**：有些命令的型別本來就沒有 `params`，缺不缺由各命令自己決定（`feedback.list` 省略今天回「缺 params」）。
 * - **多一格就拒**，訊息只指名欄位、不帶值；鍵名用 `JSON.stringify` 加引號（空字串鍵、含換行或控制字元的鍵都讀得出來）。
 * - 協定型別上合法、但這台 server 沒實作的欄位（{@link RPC_PARAMS_NOT_IMPLEMENTED}）有值回 `not_supported`，同 `attachments`、`mention`。
 *
 * **少一格不在這裡重報**：各命令自己回錯。
 */
function paramsRejection(
  id: number,
  method: RpcMethod,
  body: object,
): ReturnType<typeof errorResponse> | undefined {
  if (!Object.hasOwn(body, 'params')) return undefined;
  const params = (body as { params?: unknown }).params;
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return errorResponse(id, 'invalid_argument', `${method} 的 params 要是物件`);
  }
  const quoted = (keys: readonly string[]): string =>
    keys.map((key) => JSON.stringify(String(key))).join('、');
  const unknown = unknownParamKeys(method, params);
  if (unknown.length > 0) {
    return errorResponse(
      id,
      'invalid_argument',
      `${method} 不收這些欄位：${quoted(unknown)}（拼錯欄位名，或客戶端與這台 server 的版本對不上）`,
    );
  }
  const notImplemented: readonly string[] =
    (RPC_PARAMS_NOT_IMPLEMENTED as Partial<Record<RpcMethod, readonly string[]>>)[method] ?? [];
  const unsupported = notImplemented.filter((key) => key in params);
  if (unsupported.length > 0) {
    return errorResponse(id, 'not_supported', `這一版不支援 ${method} 的 ${quoted(unsupported)}`);
  }
  return undefined;
}

function declarationRejection(
  id: number,
  method: RpcMethod,
  params: unknown,
): ReturnType<typeof errorResponse> | undefined {
  const problem = paramsDeclarationProblem(method, params);
  return problem === undefined ? undefined : errorResponse(id, 'invalid_argument', problem);
}

/** 斜線命令的 `acceptSteer`／`acceptOpenTurn` 在收尾中拋的例外；只有 `handleSlash` 接，回 `server_closing`。 */
class ServerClosingError extends Error {
  constructor() {
    super(SERVER_CLOSING_MESSAGE);
    this.name = 'ServerClosingError';
  }
}

/** `cause` 鏈上（最多 10 環，同 `live-model.ts` 的 `causeLinks`）有沒有一環的 `code` 是 `code`。 */
function hasCode(error: unknown, code: string): boolean {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 10; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) return false;
    if ((current as { code?: unknown }).code === code) return true;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function createWireHandler(options: WireHandlerOptions): IdleSweepingWireHandler {
  /**
   * 這台 server 的交付上限，**一個 server 解一次**。
   *
   * 省略時走 schema——`parse({})` 的答案就是那一列不寫 `config:` 時的答案，所以「手搭的測試」與
   * 「出貨清單」拿到的是同一份，不是兩份各自維護的預設值。
   */
  const deliverableLimits: DeliverableFilesConfig =
    options.deliverableLimits ?? deliverableFilesConfigSchema.parse({});
  // **解一次、兩個消費點共用同一份**：即時與重播對同一則結果要截得一模一樣，不然同一張卡會
  // 「即時一個樣、重新整理另一個樣」——那正是 `tool-result-text.ts` 存在的理由。
  const toolTextLimits: ToolTextConfig = options.toolTextLimits ?? toolTextConfigSchema.parse({});
  // 同上：兩個消費點共用同一份，寫的標題與推的標題才會一字不差。
  const threadTitleLimits: NonNullable<WireHandlerOptions['threadTitleLimits']> =
    options.threadTitleLimits ?? threadTitleConfigSchema.parse({});
  /**
   * **存的是 promise 不是狀態**，而且是同步就存進去的。
   *
   * 存已完成的狀態、在 `await createAgent` 之後才寫回去的話，同一條 thread 的兩個並行
   * 請求會各建一個 agent：後寫的那個覆蓋先寫的，先建的那一個**沒有人 dispose** ——
   * 而 MCP plugin 底下是 stdio 子行程。兩個分頁同時打開就到得了，而且不會有任何錯誤
   * 訊息。順帶一提，那也會讓下面那道序列閘失效：兩個請求手上是兩個不同的執行器。
   */
  const threads = new Map<string, Promise<ThreadState>>();
  /**
   * 已經建好的那些，同步讀得到。**給列表用**：它要知道哪幾條正在跑，但不能等一條還在建的 thread
   * ——`createAgent` 可能要起 MCP 子行程，列表不該被它拖住。還在建的就是還沒在跑。
   *
   * **逐條刪除只有一條路：閒置逐出**（`evictThread`，同步刪）。
   * 進得了這張表的，是 `threadFor` 已經走完、不會再失敗的 thread（失敗那條路在 `set` 之前）；其餘時候 thread 只在
   * `close()` 一起收，那裡整張清掉。再有新的逐條收 thread 的路，要跟著刪。
   */
  const ready = new Map<string, ThreadState>();
  /** `open` 時磁碟上還沒有、所以沒先建的 thread：從那時起算閒著（有請求在途時不算），直到第一個請求把它建起來。 */
  const unbuiltSince = new Map<string, number>();
  /** 全部 thread 共用的那條下行。每條 pump 一建好就接上，見 `thread-feed.ts`。 */
  const feed =
    options.threadFeed ??
    new ThreadFeed({
      ...(options.downlinkMaxBytes === undefined
        ? {}
        : { maxQueuedBytes: options.downlinkMaxBytes }),
      warn: (message) => options.warn?.(message),
    });
  /**
   * 全域下行上一次推過的釘選、封存集合：每次整理之後拿現在的跟它比，不同才推整份。起點是建 handler 時的集合，
   * web 的起點是它最近一份列表帶的那兩個。比的是當下的集合，不是那一次變更的結果，所以並行的變更不會推出舊的那份。
   */
  const announcedSets = {
    pinned: [...(options.threadOrganization?.pinnedThreadIds ?? [])],
    archived: [...(options.threadOrganization?.archivedThreadIds ?? [])],
  };
  /**
   * 上傳收據：thread → 收據 id → 存好的檔案參照。
   * **收據只在收下它的那條 thread 有效**（查表以 thread 為鍵，拿別條 thread 的收據查不到），行程重開就失效——沒送出去的上傳不續命。
   * 收據是不透明的隨機 id，不是內容雜湊：知道某個檔的雜湊不等於有權把它掛進這條 thread 的訊息。
   */
  const receipts = new Map<string, Map<string, FileAttachmentRef>>();
  const now = options.now ?? Date.now;
  /**
   * **正在撤的 thread**：thread id → 撤完（含寫租約放掉、快照重寫）才兌現的 promise。
   *
   * 撤的那一刻 `threads` 與 `ready` 的條目就同步刪掉（之後沒有人再拿到那份舊 state），但**名額與租約要等收完才還**：
   * 容量數 `threads.size + closing.size`；同一個 thread id 的新請求在 `threadFor` 裡等這個 promise，兌現之後才組新的——
   * 不然新組的 agent 會撞上舊的那把寫租約。**兌現永不拒絕**：收尾每一步都吞錯並記一行 warn（見 `evictThread`）。
   */
  const closing = new Map<string, Promise<void>>();
  /**
   * 每條 thread 此刻有幾個請求握著它。**鍵是 thread id 不是 state**：
   * `handle()` 一進來就同步 +1，早於任何 `await`、早於 `threadFor`，所以連「thread 還不在記憶體裡」的請求也算——
   * `run.start` 在 `admitAttachmentsCore` 的 `await` 前後，這條 thread 看起來什麼都沒在做，只有這個數字擋得住逐出落在那一段、
   * 讓 `start()` 往一個已收線的 pump 送話（`submit` 拒絕、被 `start()` 吞掉，那句話就不見了）。
   */
  const httpInFlight = new Map<string, number>();
  let closed = false;
  /**
   * 不再收會開新一輪的命令了（{@link IdleSweepingWireHandler.stopAdmission}）。同步旗標：檢查與它之後的同步段落之間沒有 `await`，
   * 所以「檢查過、旗標才立」只會發生在 `admitAttachmentsCore` 那種 `await` 的前後——那一處在 `await` 回來之後重查。
   */
  let admissionStopped = false;
  /** 正在處理的這個請求是不是前台停准入之後轉來的（{@link WireHandlerOptions.frontClosing}）；跟著請求的 async 鏈走。 */
  const frontClosingScope = new AsyncLocalStorage<true>();
  /** 這一刻還收不收會開新一輪的命令：整台停了，或這個請求是收尾中的前台轉來的。 */
  const admissionClosed = (): boolean => admissionStopped || frontClosingScope.getStore() === true;

  /** 收尾中拒收這一句：附件收據由呼叫端放回去，這裡只負責回應。 */
  function serverClosing(id: number | null): Response {
    return json(errorResponse(id, SERVER_CLOSING, SERVER_CLOSING_MESSAGE));
  }

  /** 這條 thread 此刻的最後活動時間往現在推。沒載入的略過（初始時間在建好那一刻設）。 */
  function touchThread(threadId: string): void {
    const state = ready.get(threadId);
    if (state !== undefined) state.lastActiveAt = now();
  }

  /**
   * 見 {@link WireHandlerOptions.idleEvictMs}：那裡列的每一條都要成立；`releasing: true` 時「沒有下行掛著」與「沒有 LLM 標題在產生」兩條不看。
   *
   * `releasing: true` 給刪除用（`releaseThreadWriter`）：開著下行的人只讀不寫，撤出時 `pump.close()` 讓那幾條正常結束；
   * 在飛的標題由撤出時的拆掉中止，結果寫不進去，不等它自己逾時。閒置逐出照舊不撤有人在看的、也不中止標題。
   */
  function isIdle(
    threadId: string,
    state: ThreadState,
    { releasing = false }: { readonly releasing?: boolean } = {},
  ): boolean {
    const { pump } = state;
    return (
      // `agentRunning` ＝ `running` 加上 `awaitingInput`；拆開寫是為了每一條各有各的測試與突變。
      !pump.running &&
      !pump.awaitingInput &&
      pump.inbox.length === 0 &&
      pump.nextStep.length === 0 &&
      !pump.goalRoundInFlight &&
      (releasing || pump.subscriberCount === 0) &&
      (state.background?.quiescent() ?? true) &&
      !state.goalArmed() &&
      (releasing || !state.titleBusy()) &&
      !state.slashInFlight &&
      state.promptRequestsInFlight.size === 0 &&
      (httpInFlight.get(threadId) ?? 0) === 0
    );
  }

  /**
   * 把一條閒置的 thread 撤掉。**呼叫端在同一段同步程式裡剛驗過閒置**。
   *
   * 順序：同步留下「撤中」占位並刪掉 `threads`／`ready` 條目 → `pump.close()` → 收尾（`release` 的順序：下行 → 標題 → 列檔索引 →
   * 會話接線 → 落盤 → agent，每一步各自吞錯記 warn）→ 清上傳收據 → `onThreadEvicted`（重寫快照，吞錯）→ 放掉占位。
   * **本函式的 promise 永不拒絕。**
   */
  function evictThread(threadId: string, state: ThreadState): Promise<void> {
    const report = (step: string) => (error: unknown) =>
      options.warn?.(
        `[閒置逐出] thread "${threadId}" ${step}出錯（照常往下收）：${errorMessage(error)}`,
      );
    // **占位與條目刪除先同步完成，收尾才開始**：收尾裡任何同步會拋的地方（`pump.close()`）都不能讓 `finally` 搶在 `set` 之前跑。
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    closing.set(threadId, done);
    threads.delete(threadId);
    ready.delete(threadId);
    (options.info ?? options.warn)?.(
      `[閒置逐出] thread "${threadId}" 閒置 ${String(Math.round((now() - state.lastActiveAt) / 1000))} 秒，撤出記憶體（日誌在磁碟上，再開這條 thread 會照重啟後的路徑重組）`,
    );
    void (async (): Promise<void> => {
      try {
        state.pump.close();
        await state.evict(report('收尾'));
        // 收據只在收下它的那條 thread 有效，撤掉就失效——同重啟。
        receipts.delete(threadId);
        try {
          await options.onThreadEvicted?.(threadId);
        } catch (error: unknown) {
          report('通知撤完')(error);
        }
      } catch (error: unknown) {
        report('撤')(error);
      } finally {
        // 先放占位再兌現：等的人醒來時名額已經還了。
        closing.delete(threadId);
        settle();
      }
    })();
    return done;
  }

  /**
   * 刪除會話時的寫入方放手（single 模式）：停掉還在跑的一輪、等到閒置
   * （含背景子代理），再走閒置逐出的那一條撤出記憶體。**回來時寫租約已經放掉**：撤出的 promise 在 `release` 收完之後才兌現。
   * 開著的下行與在飛的標題不擋，撤出時一併收掉（閒置逐出照舊等它們）。
   * 不在記憶體裡就問對話行程，沒有行程就直接回；等不到閒置超過 {@link WireHandlerOptions.releaseIdleWaitMs}（預設 {@link RELEASE_IDLE_WAIT_MS}）就拋，不硬撤。
   */
  async function releaseThreadWriter(threadId: string, limit: WriterExitLimit): Promise<void> {
    const building = threads.get(threadId);
    if (building !== undefined) await building.catch(() => undefined);
    const retiring = closing.get(threadId);
    if (retiring !== undefined) {
      await retiring;
      return;
    }
    const state = ready.get(threadId);
    if (state === undefined) {
      // 本地沒有：per-thread 的前台，寫入方在對話行程裡，問那一條（沒有行程就是沒有寫入方，直接回）。
      await options.threadActivityElsewhere?.release?.(threadId, limit);
      return;
    }
    state.pump.cancel();
    const waitMs = options.releaseIdleWaitMs ?? RELEASE_IDLE_WAIT_MS;
    const deadline = Date.now() + waitMs;
    while (!isIdle(threadId, state, { releasing: true })) {
      if (Date.now() > deadline) {
        throw new Error(`thread "${threadId}" 等不到閒置（${String(waitMs)} 毫秒），不撤`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (ready.get(threadId) !== state) return releaseThreadWriter(threadId, limit);
    await evictThread(threadId, state);
  }

  /**
   * 掃一遍：不閒的重新計時，閒夠久的撤掉。計時器與測試共用這一支；回的 promise 在這一次撤的都撤完才兌現。
   */
  async function sweepIdle(): Promise<void> {
    const limit = options.idleEvictMs;
    if (limit === undefined || closed) return;
    const at = now();
    const started: Promise<void>[] = [];
    for (const [threadId, state] of [...ready]) {
      if (!isIdle(threadId, state)) {
        state.lastActiveAt = at;
        continue;
      }
      if (at - state.lastActiveAt >= limit) started.push(evictThread(threadId, state));
    }
    await Promise.all(started);
  }

  let sweeper: ReturnType<typeof setInterval> | undefined;
  if (options.idleEvictMs !== undefined) {
    const pollMs =
      options.idleEvictPollMs ??
      Math.min(30_000, Math.max(1000, Math.floor(options.idleEvictMs / 10)));
    sweeper = setInterval(() => void sweepIdle(), pollMs);
    // 不能讓計時器單獨撐住行程。
    sweeper.unref();
  }

  /**
   * @param fork - 剛分叉出來的子 thread 的 seed。id 是剛產生的，所以不會命中下面兩道；名額照算，**佔位在這個同步段**，
   *   查完名額到寫出任何東西之間不讓別人搶走（寫檔延到組裝之後第一次 flush）。
   */
  function threadFor(
    threadId: string,
    fork?: ThreadForkSeed,
    profile: ThreadProfile = 'full',
    owner?: ThreadOwner,
  ): Promise<ThreadState> {
    const existing = threads.get(threadId);
    if (existing !== undefined) {
      return existing;
    }
    // **這條正在被撤**：等撤完再走一遍 `threadFor`——不准拿到正在關的舊 thread，也不准在舊的寫租約放掉之前組新的。
    // 所有等的人都掛在同一個 promise 上，兌現之後第一個走進來的組新的、其餘的在上面那道 `threads.get` 命中它，所以只重建一次。
    // **已知取捨**：撤完放掉名額到等的人重新走一遍之間，別的新 thread 可能先搶走那個名額（名額本來就滿的話），
    // 這時等的人在下面那道上限檢查拿到 `thread_at_capacity`，不保證等了就一定進得來。
    const retiring = closing.get(threadId);
    if (retiring !== undefined) {
      return retiring.then(() => threadFor(threadId, fork, profile, owner));
    }
    if (options.boundThread !== undefined) {
      const bound = options.boundThread();
      if (bound !== threadId) return Promise.reject(new ThreadNotBoundError(threadId, bound));
    }
    // **thread 數上限（保險絲第 2 級）。**
    // 順序是承重的：在 `threads.get` 沒命中之後（已在行程裡的不受影響，同一個新 id 的並行請求也在上面共用同一個 promise、
    // 只佔一個名額）、在 `createAgent` 與 `threads.set` 之前（拒收不建任何資源、不留任何紀錄）。數 `threads.size` 而不是
    // `ready.size`：建構中的 promise 同步就佔了位，N 條都卡在 `createAgent` 時第 N+1 條也要被拒；建失敗 `threads.delete`
    // 之後名額就回來。沒有排隊、搶占、自動關最舊的。
    // **撤中的也佔名額**：它的寫租約與底下的資源要等收完才還。
    if (options.maxThreads !== undefined && threads.size + closing.size >= options.maxThreads) {
      const current = threads.size + closing.size;
      options.warn?.(
        `[thread 上限] 拒收新 thread "${threadId}"：行程裡已有 ${String(current)} 條，上限 ${String(options.maxThreads)}`,
      );
      return Promise.reject(
        new ThreadCapacityError(current, options.maxThreads, options.idleEvictMs),
      );
    }
    const created = (async (): Promise<ThreadState> => {
      // 刪除閘門：等完收尾的重試也走這裡，所以收尾之後的重建在這一道再查一次，不靠呼叫端記得。
      const hidden = await options.deletionGate?.hiddenReason(threadId);
      if (hidden !== undefined) throw new ThreadDeletedError(threadId, hidden);
      const threadAgent = await (fork === undefined
        ? profile === 'full' && owner === undefined
          ? options.createAgent(threadId)
          : options.createAgent(threadId, undefined, profile, owner)
        : options.createAgent(threadId, fork, undefined, owner));
      // **從這裡到回傳之間拋錯，要把剛建好的 agent 收掉。** 下面說好「下一次請求該重試」，
      // 而續接的 thread 在 `createAgent` 裡就拿了寫租約——沒人收的話，重試撞上的是**自己
      // 上一次**留下的租約。收 agent 也順便收掉它底下的東西（MCP 的子行程之類）。
      let detachFeed: (() => void) | undefined;
      // **組裝過程中每接上一樣就記在這裡**，成功路徑的 `state.dispose` 與失敗路徑的 `catch` 共用同一支
      // `release`，收的順序只有一份。
      // 沒接上的欄位還是 `undefined`，收的時候跳過。
      const attached: {
        detachTitle?: SessionTitleDetach;
        turnLabels?: TurnLabelAttachment;
        unsubscribeFileSearch?: () => void;
        unsubscribeTurns?: () => void;
        unsubscribeGoalActivation?: () => void;
        fileSearch?: WorkspaceFileSearch;
        attachment?: { detach(): Promise<void> };
        persistence?: { dispose(): Promise<void>; abandon?(): Promise<void> };
      } = {};
      /**
       * 收掉已經接上的每一樣，順序：下行 → 標題 → 列檔索引 → 會話接線 → 落盤 → agent。
       *
       * **每一步各自接住自己的錯、繼續收下一步**。
       * 錯誤交給 `collect`，由各條路自己決定怎麼報：關機收成 `AggregateError` 往外拋、逐出記 warn、組裝失敗那條路吞掉
       * （原本的錯才不會被收尾的錯蓋掉）。
       *
       * @param collect - 一步出錯就叫一次，帶步驟名稱與錯誤。
       */
      const release = async (collect: (step: string, error: unknown) => void): Promise<void> => {
        const step = async (name: string, run: () => void | Promise<void>): Promise<void> => {
          try {
            await run();
          } catch (error: unknown) {
            collect(name, error);
          }
        };
        await step('下行', () => detachFeed?.());
        // **標題最先拆**：它在任何一輪之外寫日誌，拆掉會中止還在跑的那一次，之後回來的寫不進去。
        // 排在參與者前面，理由同下一條：寫得動日誌的先停手。
        await step('標題', () => attached.detachTitle?.());
        // 每輪標籤同理：在一輪之外寫日誌，拆掉中止還在跑的分類。
        await step('每輪標籤', () => attached.turnLabels?.detach());
        // **列檔索引接著收**：中止還在背景跑的走訪，之後的查詢回空。它不寫日誌，
        // 所以排在寫得動日誌的那幾個之間哪裡都不改變誰看到什麼。
        await step('續行授權退訂', () => attached.unsubscribeGoalActivation?.());
        await step('列檔索引退訂', () => attached.unsubscribeFileSearch?.());
        await step('一輪邊緣退訂', () => attached.unsubscribeTurns?.());
        await step('列檔索引', () => attached.fileSearch?.dispose());
        // 參與者與遙測一起收，順序（參與者先、遙測最後）住在 `createCliAgent` 的 `attachSessions`。
        await step('會話接線', () => attached.attachment?.detach());
        // **落盤收在 agent 之前，但這一行的依據跟上面三條不一樣，別讀成驗過的因果。**
        // 「有這一行」是量出來的（拿掉它，`serve` 那組落盤斷言會紅）；「排在
        // `threadAgent.dispose()` 之前」是預防，今天的組裝分不出兩種順序——同
        // `cli.ts` 關機那兩行的處境與措辭。
        await step('落盤', () => attached.persistence?.dispose());
        await step('agent', () => threadAgent.dispose());
      };
      try {
        // **三個東西互相要對方，所以綁定是延後的**：port 要日誌（pump 才有）與 flush
        // （協調器才有），而 pump 的建構參數就是 port。這個格子把環打開——兩個 getter
        // 讀它，而它在 pump 與協調器各自建好之後才被填上。
        //
        // **排程器第一次問這兩格是在第一輪落定的時候**，那時兩個都填好了。
        const late: {
          log?: SessionLog;
          flush?: () => Promise<void>;
          background?: BackgroundSubagentControl;
        } = {};
        const driver = threadAgent.goalDriver?.(
          () => {
            const log = late.log;
            /* v8 ignore next -- pump 在下一行就建好，而排程器最早在第一輪落定時才問 */
            if (log === undefined) throw new Error('這條 thread 的日誌還沒建好');
            return log;
          },
          async () => void (await late.flush?.()),
          // 沒有背景 host（沒開背景續行、CLI）就是沒有在等的；host 在 `attachSessions` 之後才有，所以也是延後綁。
          (signal) => late.background?.whenChildrenSettled(signal) ?? Promise.resolve(false),
        );
        // 引用別的會話的上限與預算。預算是函式：每一批領走時問這條 thread 的選擇控制器下一步走哪一顆，見
        // `ModelSelectionHost.nextContextWindow`。沒有選擇控制器（腳本模型、沒帶 `--live`）或型錄沒有那一顆時取不到窗口，退回 64 KiB。
        const referenceSettings =
          options.sessionReferenceSettings ?? sessionReferenceConfigSchema.parse({});
        const referencePolicy: SessionReferencePolicy = {
          maxReferences: referenceSettings.maxReferences,
          budgetBytes: () =>
            referenceBudgetBytes({
              ...(referenceSettings.maxReferenceBytes !== undefined && {
                maxReferenceBytes: referenceSettings.maxReferenceBytes,
              }),
              referenceContextFraction: referenceSettings.referenceContextFraction,
              contextWindow: threadAgent.modelSelection?.nextContextWindow?.(),
            }),
        };
        const pump = new ThreadPump(
          threadAgent.agent,
          threadId,
          driver,
          threadAgent.rootSeed,
          toolTextLimits,
          threadTitleLimits,
          (message) => options.warn?.(message),
          threadAgent.stepInbox === true,
          scopedReferenceReader(options.sessionReferenceReader, threadAgent.owner),
          threadAgent.projections?.list(),
          // 上一個行程留下的子代理日誌：只有註冊了要折子代理的單元、又接了落盤才讀，見 `projection-children.ts`。
          await readProjectionChildSeeds(
            threadId,
            threadAgent.rootSeed,
            threadAgent.projections?.list() ?? [],
            options.readSubagentSession,
            options.warn,
          ),
          options.projectionFlushMs,
          // 封存的閘門：每次問都讀記憶體裡的集合，取消封存立刻生效。
          options.threadOrganization === undefined
            ? undefined
            : () => options.threadOrganization!.isArchived(threadId),
          options.downlinkMaxBytes,
          options.onTurnFailed === undefined
            ? undefined
            : (report) => options.onTurnFailed!(report),
          options.turnClock,
          threadAgent.spillStore,
          referencePolicy,
          threadAgent.hostTools,
        );
        // **緊接著建好就接上全域下行**：在它收下任何一件之前，狀態與中斷一顆都不漏。
        detachFeed = feed.attach(pump);
        late.log = pump.sessionLog;
        // 續行授權的變化送上下行。**先訂、再種**：訂閱不建服務；種子只讀已經建好的（thread 接上時服務可能已經在，
        // 例如測試與手搭的組裝），沒有就是 disarmed，pump 起始值已經是。
        attached.unsubscribeGoalActivation = driver?.onActivationChanged?.((change) =>
          pump.notifyGoalActivation(change),
        );
        const seededActivation = driver?.currentActivation?.();
        if (seededActivation !== undefined) pump.notifyGoalActivation(seededActivation);
        // 遙測與參與者一個口接完；順序見 `AttachSessions`。
        // 背景子代理結算了，通知這條 thread 的主對話：閒著就叫醒它開一輪，見 `ThreadPump.notifySettled`。
        const attachment = (attached.attachment = threadAgent.attachSessions(pump.sessions, {
          // 三個背景子代理的回呼都先推最後活動時間：一輪背景工作的起落不一定經過 pump 的狀態。
          onSettled: (settlement) => {
            touchThread(threadId);
            pump.notifySettled({
              text: settlement.text,
              summary: settlement.summary,
              reason: settlement.reason,
              ...(settlement.cause === undefined ? {} : { cause: settlement.cause }),
              senderSessionId: settlement.sessionId,
            });
          },
          // 背景子代理寫來的話：同一條路，來源是 `agent-message`（agent 寫的，不是人說的）。
          onMessage: (message) => {
            touchThread(threadId);
            pump.receiveAgentMessage({
              text: message.text,
              senderSessionId: message.sessionId,
            });
          },
          // 現況變了：整份送下行，新接上的下行補送最後一份。
          onStatus: (items) => {
            touchThread(threadId);
            pump.notifySubagentStatus(items);
          },
          ...(options.warn !== undefined && { warn: options.warn }),
          // 背景子代理的一輪失敗也進伺服器日誌：帶主對話的 thread id 與子代理自己的 run id。
          ...(options.onTurnFailed !== undefined && {
            onTurnFailed: (failure: BackgroundTurnFailure) =>
              options.onTurnFailed!({ threadId, ...failure }),
          }),
          // 背景子代理的每一步也過封存閘門。
          ...(options.threadOrganization !== undefined && {
            isArchived: () => options.threadOrganization!.isArchived(threadId),
          }),
          // 背景子代理的每一輪也有時鐘，同一列的值。
          ...(options.turnClock !== undefined && { turnClock: options.turnClock }),
        }));
        // **接在最後，理由同 `cli.ts`**：上面那個口接的三件事是觀察者，落盤排在它們後面，順序承重：
        // 排在前面的話，後面的訂閱者拋錯、子日誌撤掉重建時，落盤會撞名。
        const persistence = (attached.persistence = threadAgent.attachPersistence?.(pump.sessions));
        // **沒開落盤時 `flush` 就整個缺席**，而不是一個假裝成功的 no-op：`late.flush?.()`
        // 的缺席語意就是「這條路上沒有耐久檢查點」，同 `attachPersistence` 自己的規矩。
        late.flush = persistence === undefined ? undefined : () => persistence.flush();
        pump.setFlushBeforeResume(async () => persistence?.flush());
        // **LLM 標題接在落盤之後**，同 `cli.ts`：它寫的兩顆照常落地。只接 root，子代理的日誌不排。
        attached.detachTitle = threadAgent.attachTitle?.(pump.sessionLog, (message) =>
          options.warn?.(`[標題] thread ${threadId} ${message}`),
        );
        // 每輪標籤同標題：接在落盤之後、只接 root。
        attached.turnLabels = threadAgent.attachTurnLabels?.(pump.sessionLog, (message) =>
          options.warn?.(`[每輪標籤] thread ${threadId} ${message}`),
        );
        // **列檔索引跟 pump 同一刻建**：它要聽的是這條 thread 的 root 日誌，而那份日誌在這裡誕生。
        const fileSearch = (attached.fileSearch =
          threadAgent.workspaceRoot === undefined
            ? undefined
            : new WorkspaceFileSearch(threadAgent.workspaceRoot));
        attached.unsubscribeFileSearch = fileSearch
          ? pump.sessionLog.subscribe((event) => {
              if (event.type === 'tool/result') fileSearch.invalidate();
            })
          : undefined;
        const onTurn = options.onTurn;
        const turnEdges = new TurnEdges();
        attached.unsubscribeTurns = onTurn
          ? pump.sessionLog.subscribe((event) => {
              const edge = turnEdges.push(event);
              if (edge.begin) onTurn(threadId, 'begin');
              else if (edge.closer !== null) onTurn(threadId, 'end');
            })
          : undefined;
        late.background = attachment.background;
        const state: ThreadState = {
          pump,
          commands: threadAgent.commands,
          // **建在這裡**：日誌是 pump 建的（一個 thread 一份），而這一行正是它誕生的地方
          // ——跟上面兩條接線同一個位置，理由也同一個。
          executor: createCommandExecutor({
            commands: threadAgent.commands,
            sessionLog: pump.sessionLog,
            // 命令要送的話跟 `run.start` 收的話同一道驗：引用不能用、native 下太大，都讓命令在動任何東西之前失敗。
            acceptSteer: (text) => {
              // 收尾中不替命令開新一輪：在命令動任何域之前就拒收，命令落定成 `error`、什麼都沒改。`handleSlash` 認這個例外回 `server_closing`。
              if (admissionClosed()) throw new ServerClosingError();
              const referenced = pump.referencedText(text).text;
              if (options.agentLoop !== 'native') return;
              const rejection = humanMessageRejection(referenced);
              if (rejection !== undefined) throw new Error(rejection);
            },
            // 同一道閘，給「不 steer、但改了域之後排程器自己開一輪」的命令（`/goal <目標>`、`/goal resume`）：在寫日誌之前拒。
            acceptOpenTurn: () => {
              if (admissionClosed()) throw new ServerClosingError();
            },
          }),
          feedback: threadAgent.feedback,
          workspaceChanges: threadAgent.workspaceChanges,
          permissionPresets: threadAgent.permissionPresets,
          subagentKinds: threadAgent.subagentKinds,
          delegationTool: threadAgent.delegationTool,
          profile: threadAgent.profile ?? 'full',
          owner: threadAgent.owner,
          hostTools: threadAgent.hostTools,
          skillCatalog: threadAgent.skillCatalog,
          modelSelection: threadAgent.modelSelection,
          // **就是 seed 的長度**，不另外傳一個數字：兩個來源各記一次的話，有一天它們會不一樣，
          // 而那時錯的方向是「把重播的事件當成這個行程寫的」——靜靜讀到另一個工作區的同名檔。
          storedCount: threadAgent.rootSeed?.length ?? 0,
          storedHeader: () => persistence?.rootHeader?.(),
          flushPending: async () => {
            await persistence?.flushPending?.();
          },
          workspaceRoot: threadAgent.workspaceRoot,
          resumedWorkspaceRoot: threadAgent.resumedWorkspaceRoot,
          fileSearch,
          background: attachment.background,
          slashInFlight: false,
          promptRequestsInFlight: new Map(),
          lastActiveAt: now(),
          titleBusy: () =>
            (attached.detachTitle?.busy?.() ?? false) ||
            (attached.turnLabels?.detach.busy() ?? false),
          turnLabels: attached.turnLabels,
          goalControl: threadAgent.goalControl?.(() => pump.sessionLog),
          goalArmed: () => {
            if (driver === undefined) return false;
            try {
              // **不建立的讀法優先**：逐出掃描對每條 thread 每輪問一次，用 `goal()` 會對一條從沒碰過 goal 的 thread 觸發整份日誌的重播。
              // 手搭的測試替身沒有 `armed`，退回 `goal()`。
              if (driver.armed !== undefined) return driver.armed();
              const goal = driver.goal();
              return goal?.phase === 'active' && goal.activation === 'armed';
            } catch {
              // 服務建了、但 goal 串的折疊壞掉：讀不出來就當「不閒置」，保守不撤。掃描是 `void sweepIdle()`，這裡拋會變成沒人接的 rejection。
              return true;
            }
          },
          dispose: async () => {
            const failures: Error[] = [];
            await release((step, error) => {
              failures.push(new Error(`${step}收尾失敗`, { cause: error }));
            });
            // 外層 `close()` 一律聚合並包 thread id。
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) {
              throw new AggregateError(
                failures,
                `thread "${threadId}" 收尾失敗：${failures.map(errorChain).join('; ')}`,
              );
            }
          },
          evict: (report) => release((_step, error) => report(error)),
        };
        // **pump 狀態一變就往現在推最後活動時間**：run 起落、掛上與撤回中斷，都經 `watch` 講出來。
        pump.watch(() => {
          state.lastActiveAt = now();
        });
        // **分叉的子 thread 在這裡第一次排空**：seed 這一刻才實體化成檔。排在登記 `ready` 之前：寫不進去就走下面的 `catch` 收掉（落盤那一步關把手）、
        // 不登記。**從接上落盤到這一行之間不准有 await**：協調器一接上就開批次窗口，
        // 中間讓出去的話窗口到期會先把 seed 寫出去，下面的丟棄就救不回來。
        if (fork !== undefined) await pump.sessions.flush(pump.sessionLog);
        ready.set(threadId, state);
        return state;
      } catch (error) {
        // 建不起來的那條不留在全域下行上：它的中斷永遠答不到。已經接上的每一樣也一併收掉：
        // 下一次請求用同一個 thread id 重組，舊的訂閱、背景 host、落盤不收的話會和新的並存。
        // 組裝失敗那條路：收尾的錯沒有人能處理，吞掉，原本的錯才不會被蓋掉。
        // **還沒發佈的分叉子 thread 丟掉落盤、不排空**：磁碟上不留這條；`dispose` 會先排空，等於把 seed 寫出去。**排在 `release` 之前、
        // 同步呼叫**：`release` 前幾步會 await，批次窗口在那之間到期就會把 seed 寫出去。
        const persistence = attached.persistence;
        if (fork !== undefined && persistence?.abandon !== undefined) {
          delete attached.persistence;
          await persistence.abandon().catch(() => undefined);
        }
        await release(() => undefined);
        throw error;
      }
    })();
    // 建不起來就不要把失敗記在那個 thread 上——下一次請求該重試，不是永遠拿到同一個錯。
    const tracked = created.catch((error: unknown) => {
      threads.delete(threadId);
      throw error;
    });
    threads.set(threadId, tracked);
    return tracked;
  }

  /**
   * 這條 thread；**建不起來就回一個協定層的錯**，不拋。
   *
   * `handle()` 不接錯，讓 `threadFor` 的 rejection 往上冒的話，`wire-server.ts` 只會回一個空的 400，
   * client 拿不到錯誤封包。這種失敗屬於協定層：
   * 請求本身沒有錯，是這條 thread 起不來（壞掉的日誌、目錄對不上……）。
   * 協定的錯誤碼裡沒有「thread 起不來」，最近的是 `unknown_error`。**原因只經 {@link WireHandlerOptions.warn} 記下，不上線**：
   * 沒接 warn 就沒有地方記。走到這裡的錯來源數不完（Node 的 fs 錯誤、設定層訊息、帶堆疊的 `StartupError`），
   * 帶不帶主機路徑看來源，所以不逐類清洗。
   * **例外是滿了**（{@link ThreadCapacityError}）：那不是壞了，回 `thread_at_capacity`；
   * 還有**這個 id 是子代理的會話**（{@link SubagentSessionError}）：回 `thread_is_subagent`；
   * 以及**日誌裡有一則太深、灌不回存檔點**（`checkpoint_depth_exceeded`）：回 `thread_history_too_deep`，
   * 認 `cause` 鏈上任何一環的碼（同 `classifyTurnFailure` 認碼不認訊息）；
   * 還有**寫租約被別的寫入者握著**（{@link SessionAlreadyOwnedError}）：回 `thread_writer_held`；
   * 以及**日誌超過這個行程的額度**（{@link SessionLogTooLargeError}）：單份太大回 `thread_log_too_large`，額度被佔滿回 `thread_log_busy`；
   * 還有**日誌記的可寫根這台接不上**（{@link ResumeWorkspaceConflictError}）：回 `thread_root_mismatch`，訊息不帶主機路徑；
   * 還有**這條會話正在刪除或已刪除**（{@link ThreadDeletedError}）：回 `thread_deleted`，什麼時候打得開見 `THREAD_DELETED`。
   *
   * @param threadId - 哪一條。
   * @param id - 回給哪一顆上行封包；下行那條沒有，是 `null`。
   * @param principal - 發請求的身分。`undefined` 只給不經請求的內部路徑（分叉收養），這時不記擁有者、也不核。
   * @param route - 嵌入連線被拒時記進稽核的路由種類（{@link refuseEmbed}）。
   * @returns 這條 thread，或一個已經包好的錯誤回應。
   */
  async function threadOrError(
    threadId: string,
    id: number | null,
    fork: ThreadForkSeed | undefined,
    profile: ThreadProfile,
    principal: WirePrincipal | undefined,
    route: EmbedAccessRoute = 'command',
    forkOwner?: ThreadOwner,
  ): Promise<ThreadState | Response> {
    try {
      const recorded =
        forkOwner ?? (principal === undefined ? undefined : ownerToRecord(principal));
      const owner =
        recorded !== undefined && (profile === 'embed') === (recorded.kind === undefined)
          ? recorded
          : undefined;
      const thread = await threadFor(threadId, fork, profile, owner);
      // 建好之後再核一次：同一個新 id 被獨立頁面或別的嵌入身分先建起來的話，這條連線拿到的是那一條（`threadFor` 共用同一個 promise）。
      if (profile === 'embed') {
        if (thread.profile !== 'embed') {
          return refuseEmbed('not_embedded', id, threadId, principal, route);
        }
        if (principal === undefined || !mayOpenEmbedThread(principal, thread.owner)) {
          return refuseEmbed('thread_not_owned', id, threadId, principal, route);
        }
      } else if (principal?.kind === 'account' && !mayAccountOpenThread(principal, thread)) {
        return accountNotOwned(id, threadId);
      }
      return thread;
    } catch (error: unknown) {
      return threadFailure(threadId, id, error);
    }
  }

  /**
   * {@link threadOrError} 建不起來時回的錯。嵌入連線冷讀 header 讀不了時（`embedRequestRefusal`）也走這一支，碼跟獨立頁面打開同一條時一樣。
   * 碼的對應見 {@link threadOrError}。
   *
   * @param id - 回給哪一顆上行封包；下行那條、與嵌入連線的第一道（還沒解析 body）是 `null`。
   */
  function threadFailure(threadId: string, id: number | null, error: unknown): Response {
    // 滿了不是「壞了」：專用碼、不加「建不起來」的前綴，message 自己講上限與下一步。
    if (error instanceof ThreadCapacityError) {
      return json(errorResponse(id, THREAD_AT_CAPACITY, error.message));
    }
    if (error instanceof ThreadNotBoundError) {
      return json(errorResponse(id, THREAD_NOT_BOUND, error.message));
    }
    if (error instanceof ThreadDeletedError) {
      return json(errorResponse(id, THREAD_DELETED, error.message));
    }
    // 子代理的會話不是 thread：專用碼、不加「建不起來」的前綴，重試沒用。
    if (error instanceof SubagentSessionError) {
      return json(errorResponse(id, THREAD_IS_SUBAGENT, error.message));
    }
    // 別的寫入者握著這份會話：不是壞了，對方放掉之後再送就不會再因此被拒。專用碼、不加「建不起來」的前綴。
    if (error instanceof SessionAlreadyOwnedError) {
      return json(
        errorResponse(
          id,
          THREAD_WRITER_HELD,
          `會話 "${error.id}" 正由另一個寫入者握著（多半是另一個行程還開著這條 thread），serve 沒有開它。` +
            '等握著它的那個行程關掉這條 thread 或結束之後再試。',
        ),
      );
    }
    // 日誌超過額度不是壞了：專用碼、不加「建不起來」的前綴，兩種的差別是等了有沒有用。
    if (error instanceof SessionLogTooLargeError) {
      return json(
        errorResponse(
          id,
          error.reason === 'too-large' ? THREAD_LOG_TOO_LARGE : THREAD_LOG_BUSY,
          error.message,
        ),
      );
    }
    // 可寫根接不上不是壞了：專用碼，兩個根只進 serve 的日誌，不上線。
    if (error instanceof ResumeWorkspaceConflictError) {
      options.warn?.(`[thread] "${threadId}" ${error.message}`);
      return json(
        errorResponse(
          id,
          THREAD_ROOT_MISMATCH,
          error.otherHome
            ? `會話 "${error.sessionId}" 的檔案多半在另一個 harness home 底下，這台 serve 沒有開它。要回原本的 home 才打得開。`
            : `會話 "${error.sessionId}" 跑在另一個 --workspace，這台 serve 沒有開它。要用原本的 --workspace 才打得開。`,
        ),
      );
    }
    const reason = errorMessage(error);
    // 日誌太深不是暫時壞了：專用碼，重試沒用。這條的原因上線：訊息帶「建不起來」與第幾顆事件、幾層。
    if (hasCode(error, CHECKPOINT_DEPTH_EXCEEDED)) {
      return json(errorResponse(id, THREAD_HISTORY_TOO_DEEP, `這條 thread 建不起來：${reason}`));
    }
    options.warn?.(`[thread] "${threadId}" 建不起來：${reason}`);
    return json(
      errorResponse(id, 'unknown_error', '這條 thread 建不起來，原因記在 serve 的日誌。'),
    );
  }

  /**
   * `POST /threads/:id/uploads`：契約見 `@nexus/wire` 的 `attachments.ts`。
   * body 是原始位元組，**串流進附件儲存**（不聚合），回一張收據。沒開過的 thread 為它建起來（收據要綁在一條 thread 上）。
   */
  async function handleUpload(
    threadId: string,
    search: URLSearchParams,
    request: Request,
    principal: WirePrincipal,
  ): Promise<Response> {
    const store = options.attachments;
    if (store === undefined) {
      return json(errorResponse(null, 'not_supported', '這個組裝沒有附件儲存，不收上傳'));
    }
    const thread = await threadOrError(threadId, null, undefined, 'full', principal);
    if (thread instanceof Response) return thread;
    let ref: FileAttachmentRef;
    try {
      ref = await store.save({
        data: requestBodyChunks(request.body),
        name: search.get(UPLOAD_NAME_PARAM) ?? undefined,
        signal: request.signal,
        maxBytes: options.maxUploadBytes,
      });
    } catch (error: unknown) {
      if (error instanceof AttachmentError && error.code === 'ATTACHMENT_TOO_LARGE') {
        return json(errorResponse(null, 'invalid_argument', error.message));
      }
      return json(
        errorResponse(
          null,
          'unknown_error',
          withheldReason(
            options.warn,
            '上傳沒存成',
            `[上傳] thread ${threadId} 的上傳沒存成`,
            error,
          ),
        ),
      );
    }
    // 存的期間這條 thread 被收掉了（`close()`）：收據進不了表，回錯而不是發一張沒人認的收據。
    if (ready.get(threadId) !== thread) {
      return json(errorResponse(null, 'unknown_error', '這條 thread 在上傳完成前已經關閉'));
    }
    const receiptId = crypto.randomUUID();
    let own = receipts.get(threadId);
    if (own === undefined) {
      own = new Map();
      receipts.set(threadId, own);
    }
    own.set(receiptId, ref);
    const response: UploadResponse = {
      type: 'success',
      result: { receiptId, name: ref.name, bytes: ref.bytes },
    };
    return json(response);
  }

  /**
   * `GET /threads/:id/attachments/:attachmentId`：契約見 `@nexus/wire` 的
   * `attachmentPath`。**授權＝這條 thread 的日誌引用過它**（`referencedImage`），不是知道 id。
   * 讀記憶體裡那份 root 日誌（含還沒落盤的），**只讀已經載入的 thread**：沒載入的一律 `attachment_not_found`，不為了讀圖建 thread。
   * 沒引用、編號不合格式、thread 不存在不細分（見 `ATTACHMENT_NOT_FOUND`）；引用了但位元組讀不回來（儲存被清掉、大小或雜湊對不上、檔頭的媒體類型或寬高跟參照對不上）是 `unknown_error`。
   */
  async function handleAttachment(threadId: string, attachmentId: string): Promise<Response> {
    const store = options.attachments;
    if (store === undefined) {
      return json(errorResponse(null, 'not_supported', '這個組裝沒有附件儲存，不能讀圖'));
    }
    const notFound = () =>
      json(errorResponse(null, ATTACHMENT_NOT_FOUND, '這條 thread 沒有引用過這張圖'));
    const existing = threads.get(threadId);
    const thread = existing === undefined ? undefined : await existing.catch(() => undefined);
    if (thread === undefined) return notFound();
    const ref = referencedImage(thread.pump.sessionLog.events, attachmentId);
    if (ref === undefined) return notFound();
    try {
      const bytes = await store.readImage(ref);
      const response: AttachmentReadResponse = {
        type: 'success',
        result: {
          attachment: { type: 'image', ...ref },
          data: Buffer.from(bytes).toString('base64'),
        },
      };
      return json(response);
    } catch (error: unknown) {
      return json(
        errorResponse(
          null,
          'unknown_error',
          withheldReason(
            options.warn,
            '圖讀不回來',
            `[讀圖] thread ${threadId} 的圖 ${attachmentId} 讀不回來`,
            error,
          ),
        ),
      );
    }
  }

  /**
   * 請求 `params.attachments` 的形狀檢查（`run.start` 與 `slash.run` 共用）：省略或空陣列＝沒有；不是陣列、沒有附件儲存、
   * 形狀壞掉各回對應的錯誤。
   */
  function attachmentsParam(
    id: number,
    method: string,
    params: unknown,
  ): readonly PromptAttachment[] | Response {
    const attachments = (params as { attachments?: unknown } | null)?.attachments;
    if (attachments === undefined) return [];
    if (!Array.isArray(attachments)) {
      return json(errorResponse(id, 'invalid_argument', `${method} 的 attachments 要是陣列`));
    }
    if (attachments.length === 0) return [];
    if (options.attachments === undefined) {
      return json(errorResponse(id, 'not_supported', '這個組裝沒有附件儲存，不收附件'));
    }
    const shaped = promptAttachmentsOf(attachments);
    if (typeof shaped === 'string') return json(errorResponse(id, 'invalid_argument', shaped));
    return shaped;
  }

  /**
   * 收下一句話帶的附件：**全部通過才收，一張不行整句拒收**。
   *
   * 1. **收圖檢查**：這條 thread 下一個請求用的那顆宣告了輸入種類、而裡面沒有 `image` → `model_does_not_support_images`；
   *    什麼都沒宣告照收。檢查在碰收據、解 base64 之前。
   * 2. **收據**：必須是這條 thread 發的、沒用過的；同一句話不能用兩次。**收下的那一刻就從表裡拿掉**（同步，賽跑的第二個請求拿不到），
   *    後面任何一步失敗再放回去——整句拒收，使用者可以修了重送，檔案不必重傳。
   * 3. **圖**：五道上限與格式（`image-intake.ts`：每張位元組、每句張數、每句總量、每張像素、每張單邊），通過才存進附件儲存。
   *
   * 不碰回應格式（`run.start` 與 `slash.run` 共用）：成功時附帶「放回收據」的 `restore`，拒收時給碼與訊息。
   *
   * @returns 參照（照選取順序，只放參照）加 `restore`，或要回給呼叫端的錯誤。
   */
  async function admitAttachmentsCore(
    thread: ThreadState,
    threadId: string,
    attachments: readonly PromptAttachment[],
  ): Promise<AdmitOutcome> {
    const store = options.attachments;
    /* v8 ignore next -- 呼叫端已擋過。 */
    if (store === undefined) {
      return { kind: 'rejected', code: 'not_supported', message: '這個組裝沒有附件儲存' };
    }
    const images = attachments.filter(
      (attachment): attachment is Extract<PromptAttachment, { type: 'image' }> =>
        attachment.type === 'image',
    );
    if (images.length > 0 && thread.modelSelection?.imageSupport?.() === 'rejects') {
      return {
        kind: 'rejected',
        code: MODEL_DOES_NOT_SUPPORT_IMAGES,
        message: '目前的模型不收圖片：換一顆能看圖的模型，或拿掉圖片再送',
      };
    }
    const own = receipts.get(threadId);
    const taken: [string, FileAttachmentRef][] = [];
    const restore = () => {
      if (own === undefined) return;
      for (const [receiptId, ref] of taken) own.set(receiptId, ref);
    };
    const resolved = new Map<PromptAttachment, FileAttachmentRef>();
    for (const attachment of attachments) {
      if (attachment.type !== 'file') continue;
      const ref = own?.get(attachment.receiptId);
      if (own === undefined || ref === undefined) {
        restore();
        return {
          kind: 'rejected',
          code: 'invalid_argument',
          message: `收據 ${attachment.receiptId} 不存在、已經用過，或不是這條 thread 發的`,
        };
      }
      own.delete(attachment.receiptId);
      taken.push([attachment.receiptId, ref]);
      resolved.set(attachment, ref);
    }
    try {
      const refs = await store.saveImages(admitImages(images));
      const saved = new Map<PromptAttachment, ImageAttachmentRef>(
        refs.map((ref, index) => [images[index]!, ref]),
      );
      return {
        kind: 'admitted',
        restore,
        attachments: attachments.map((attachment): AttachmentRef => {
          const file = resolved.get(attachment);
          if (file !== undefined) return { type: 'file', ...file };
          return { type: 'image', ...saved.get(attachment)! };
        }),
      };
    } catch (error: unknown) {
      restore();
      if (error instanceof ImageIntakeError) {
        return { kind: 'rejected', code: 'invalid_argument', message: error.message };
      }
      return {
        kind: 'rejected',
        code: 'unknown_error',
        message: withheldReason(
          options.warn,
          '圖存不下',
          `[附件] thread ${threadId} 的圖存不下`,
          error,
        ),
      };
    }
  }

  function openStream(
    pump: ThreadPump,
    threadId: string,
    channels: readonly WireChannel[],
    signal: AbortSignal,
  ): Response {
    return sseResponse(touchOnEnd(pump.subscribe(channels, signal), threadId), encodeSseFrame, {
      where: `thread ${threadId}`,
      describe: (event) => event.method,
      ...(options.warn !== undefined && { warn: options.warn }),
    });
  }

  /** 一條登記中的嵌入版下行。 */
  interface OpenEmbedStream {
    /** 開線那個請求的標頭：mux 上是升級當下的那一份（`wire-mux.ts` 的 `logicalHeaders`）。 */
    readonly headers: Headers;
    /** 收尾：記 `closed` 或 `cut`、拿出登記。冪等，先到的算。 */
    readonly end: (
      how: { readonly by: 'client' | 'server' } | { readonly cut: EmbedCookieRefusal },
    ) => void;
    /** 切掉：之後產生器不再交出任何一顆，pump 那一側的訂閱跟著中止。 */
    readonly cut: AbortController;
  }

  const embedStreams = new Set<OpenEmbedStream>();
  let embedScan: ReturnType<typeof setInterval> | undefined;

  /**
   * 開一條嵌入身分的 thread 下行：先記 `opened`、寫好才開（寫不進去回 500、不訂閱），再登記給掃描。寫好時請求已中止或 handler 已收掉：記 `closed`、回 503，不開線。
   * 切掉時 `untilCut` 每交出一顆之前先看切了沒：pump 只認 `signal`，中止之後還是會把佇列裡排著的吐完（`thread-pump.ts` 的 `#drain`）。
   */
  async function openEmbedStream(
    guard: EmbedStreamGuard,
    pump: ThreadPump,
    threadId: string,
    channels: readonly WireChannel[],
    signal: AbortSignal,
    headers: Headers,
    principal: EmbedPrincipal,
  ): Promise<Response> {
    const audit = guard.audit();
    const base = { ...auditIdentity(principal), threadId, streamId: randomUUID() };
    try {
      if (audit === undefined) throw new Error('稽核紀錄還沒打開');
      await audit.recordStream({ outcome: 'opened', ...base });
    } catch (error: unknown) {
      options.warn?.(
        `[嵌入下行] thread ${threadId} 的稽核紀錄寫不進去，這條下行不開：${String(error)}`,
      );
      return new Response('audit unavailable', {
        status: 500,
        headers: { 'cache-control': 'no-store' },
      });
    }
    const cut = new AbortController();
    let ended = false;
    const onAbort = () => entry.end({ by: 'client' });
    const entry: OpenEmbedStream = {
      headers,
      cut,
      end: (how) => {
        if (ended) return;
        ended = true;
        signal.removeEventListener('abort', onAbort);
        embedStreams.delete(entry);
        if (embedStreams.size === 0 && embedScan !== undefined) {
          clearInterval(embedScan);
          embedScan = undefined;
        }
        audit
          .recordStream(
            'cut' in how
              ? { outcome: 'cut', ...base, reason: how.cut }
              : { outcome: 'closed', ...base, by: how.by },
          )
          .catch((error: unknown) => {
            options.warn?.(
              `[嵌入下行] thread ${threadId} 收線的稽核紀錄寫不進去：${String(error)}`,
            );
          });
      },
    };
    // 請求已中止：本體沒人讀，產生器不會開始、`#drain` 的 `finally` 不跑，訂閱了就留在 pump 上擋住閒置逐出。
    // handler 已收掉：`close()` 逐條收尾那一輪已經跑過，之後登記的收不到，掃描計時器也不該再起。
    if (signal.aborted || closed) {
      entry.end({ by: signal.aborted ? 'client' : 'server' });
      return new Response('stream not opened', {
        status: 503,
        headers: { 'cache-control': 'no-store' },
      });
    }
    embedStreams.add(entry);
    // 產生器從沒被拉過就被放掉時 `finally` 不跑（`sse-response.ts` 的 `cancel`）：請求一中止就收尾，不等它。
    signal.addEventListener('abort', onAbort, { once: true });
    if (embedScan === undefined) {
      embedScan = setInterval(() => {
        scanEmbedStreams(guard);
      }, guard.intervalMs ?? IDENTITY_TABLE_STAT_INTERVAL_MS);
      embedScan.unref();
    }
    const events = pump.subscribe(channels, AbortSignal.any([signal, cut.signal]));
    return sseResponse(
      untilCut(touchOnEnd(events, threadId), cut.signal, () => {
        entry.end({ by: signal.aborted ? 'client' : 'server' });
      }),
      encodeSseFrame,
      {
        where: `thread ${threadId}`,
        describe: (event) => event.method,
        ...(options.warn !== undefined && { warn: options.warn }),
        cut: cut.signal,
      },
    );
  }

  /**
   * 拿每條登記中的嵌入版下行開線時的標頭重驗一次。同一輪裡同一個 Host 加同一串 cookie 只驗一次：mux 上同一條連線的每條串流是同一份標頭。
   */
  function scanEmbedStreams(guard: EmbedStreamGuard): void {
    const verdicts = new Map<string, EmbedCookieVerdict>();
    for (const entry of [...embedStreams]) {
      const key = `${entry.headers.get('host') ?? ''}\n${entry.headers.get('cookie') ?? ''}`;
      let verdict = verdicts.get(key);
      if (verdict === undefined) {
        verdict = guard.recheck(entry.headers);
        verdicts.set(key, verdict);
      }
      if (verdict.ok) continue;
      entry.end({ cut: verdict.reason });
      entry.cut.abort(new StreamCutError(`嵌入版下行重驗沒過，已切掉（${verdict.reason}）`));
    }
  }

  /**
   * 下行放掉（頁籤關了、中止、串流結束）的那一刻把這條 thread 的最後活動時間推到現在：閒置計時從放掉那一刻起算，
   * 不是從上一次掃描看到它還掛著的時候。`pump.subscribe` 在呼叫時就同步註冊了訂閱者，這裡只管放掉。
   */
  async function* touchOnEnd<T>(
    events: AsyncGenerator<T, void, undefined>,
    threadId: string,
  ): AsyncGenerator<T, void, undefined> {
    try {
      yield* events;
    } finally {
      touchThread(threadId);
    }
  }

  /**
   * 帳號的全域下行：只留自己的 thread 的框（狀態、等人回答、接上、刪除），封存與釘選的整份集合也過成自己的。
   * `input-requested` 帶著那一題的全文，一定要擋。看不出是誰的（磁碟上還沒有、讀不了）一律不給；擁有者不會變，看得到的記下來不再問。
   */
  async function* ownFeedFrames(
    source: AsyncGenerator<ThreadFeedFrame, void, undefined>,
    principal: AccountPrincipal,
    signal: AbortSignal,
  ): AsyncGenerator<ThreadFeedFrame, void, undefined> {
    const mineById = new Set<string>();
    const mayThread = async (threadId: string): Promise<boolean> => {
      if (mineById.has(threadId)) return true;
      let access: Awaited<ReturnType<typeof accessOfThread>>;
      try {
        access = await accessOfThread(threadId);
      } catch {
        return false;
      }
      if (access === undefined || !mayAccountOpenThread(principal, access)) return false;
      mineById.add(threadId);
      return true;
    };
    const lastSets = { archived: '', pinned: '' };
    for await (const frame of source) {
      if (frame.type === 'archived' || frame.type === 'pinned') {
        const ids = await visibleIds(
          principal,
          frame.type === 'archived' ? frame.archivedThreadIds : frame.pinnedThreadIds,
          signal,
        );
        const key = JSON.stringify(ids);
        if (lastSets[frame.type] === key) continue;
        lastSets[frame.type] = key;
        yield frame.type === 'archived'
          ? { type: 'archived', archivedThreadIds: ids }
          : { type: 'pinned', pinnedThreadIds: ids };
      } else if (frame.type === 'removed') {
        let by: WirePrincipal | undefined;
        try {
          by = await deletedByOf(frame.threadId);
        } catch {
          continue;
        }
        if (deletedByAccount(by, principal)) yield frame;
      } else if (await mayThread(frame.threadId)) {
        yield frame;
      }
    }
  }

  /** `GET /threads/feed`：契約見 `@nexus/wire` 的 `THREAD_FEED_PATH`。不建任何一條 thread。 */
  function openFeed(signal: AbortSignal, principal: WirePrincipal): Response {
    const frames =
      principal.kind === 'account'
        ? ownFeedFrames(feed.subscribe(signal), principal, signal)
        : feed.subscribe(signal);
    return sseResponse(frames, (frame) => encodeSseData(frame.type, frame), {
      where: '全域下行',
      describe: (frame) => frame.type,
      ...(options.warn !== undefined && { warn: options.warn }),
    });
  }

  async function handleStream(
    threadId: string,
    body: unknown,
    signal: AbortSignal,
    profile: ThreadProfile,
    principal: WirePrincipal,
    headers: Headers,
  ): Promise<Response> {
    const request = body as EventStreamRequest;
    if (typeof request !== 'object' || request === null) {
      return json(errorResponse(null, 'invalid_argument', 'body 不是 EventStreamRequest'));
    }
    if (request.since !== undefined) {
      // **明確拒絕，不靜靜忽略。** 靜靜忽略會生出看不見的斷檔；重播要能做得先有
      // frame 的持久化。接回來的方式是重開這條線 ＋ 重抓歷史。
      return json(
        errorResponse(null, 'not_supported', '這一版不支援 since 重播：重開下行並重抓歷史'),
      );
    }
    if (request.namespaces !== undefined || request.depth !== undefined) {
      return json(errorResponse(null, 'not_supported', '這一版不支援 namespace 過濾'));
    }
    const channels = requestedChannels(request);
    if (channels === undefined) {
      return json(errorResponse(null, 'invalid_argument', 'channels 必須是非空的白名單子集'));
    }
    const thread = await threadOrError(threadId, null, undefined, profile, principal, 'stream');
    if (thread instanceof Response) return thread;
    if (profile === 'embed' && principal.kind === 'embed' && options.embedStreams !== undefined) {
      return openEmbedStream(
        options.embedStreams,
        thread.pump,
        threadId,
        channels,
        signal,
        headers,
        principal,
      );
    }
    return openStream(thread.pump, threadId, channels, signal);
  }

  async function handleCommand(
    threadId: string,
    method: string,
    body: unknown,
    signal: AbortSignal,
    profile: ThreadProfile,
    principal: WirePrincipal,
  ): Promise<Response> {
    if (!isRpcMethod(method)) {
      return new Response('not found', { status: 404 });
    }
    // **信封先於內容**：協定的 `Command` 與斜線命令那兩支各有各的 params，但
    // `id` 與 `method` 是共通的，而下面那條路徑／封包的比對兩邊都受它管。
    const envelope = body as { id?: unknown; method?: unknown };
    if (typeof envelope !== 'object' || envelope === null || typeof envelope.id !== 'number') {
      return json(errorResponse(null, 'invalid_argument', 'body 不是上行封包'));
    }
    if (envelope.method !== method) {
      return json(
        errorResponse(
          envelope.id,
          'invalid_argument',
          `封包的 method "${String(envelope.method)}" 與路徑 "${method}" 不合`,
        ),
      );
    }
    // **精確鍵集**：信封過了、進任何一支命令之前，`params` 多出協定沒定義的欄位就拒（拼錯的欄位名不會被靜靜忽略）。
    const rejected = paramsRejection(envelope.id, method, envelope);
    if (rejected !== undefined) return json(rejected);
    if (profile === 'embed' && !EMBED_COMMAND_METHODS.has(method)) {
      return json(errorResponse(envelope.id, 'not_supported', `嵌入的對話框不支援 ${method}`));
    }

    if (isRunCancelMethod(method)) {
      // 中止這一輪：**受理就回，不等停穩**，停下來的事實走下行。不查是哪個分頁送的，也不看
      // `slashInFlight`：斜線命令有自己的中止路，`run.cancel` 只管 agent 這一輪。
      //
      // **不經 `threadFor`**：那會替一條沒人開過的 thread 建一個 agent（連 MCP 子行程），
      // 只為了中止一件不存在的事。沒建過的就是閒著，照「閒著時中止什麼都不做」回受理。
      const existing = threads.get(threadId);
      // 記憶體裡沒有它才需要問（子代理的會話永遠進不了 `threads`）；冷讀失敗當「不是」——中止是盡力而為，這條路本來就沒有東西在跑。
      if (existing === undefined && (await asSubagentSession(threadId))) {
        return json(
          errorResponse(
            envelope.id,
            THREAD_IS_SUBAGENT,
            new SubagentSessionError(threadId).message,
          ),
        );
      }
      if (existing !== undefined) {
        // 建到一半的等它建好再中止；建不起來的就沒有東西可停。
        const thread = await existing.catch(() => undefined);
        thread?.pump.cancel();
      }
      return json(
        successResponse('run.cancel', envelope.id, { ok: true, value: { accepted: true } }),
      );
    }
    // **收尾中不開新一輪**。冷 thread 擋在 `threadFor` 之前：不為一句不會收的話組 agent、起 MCP 子行程再拆掉。熱的 thread 的
    // `run.start` 在下面、request_id 去重**之後**才擋（窗前收過的重送要拿回原本的 `run_id`）。`slash.run` 看不出一行會不會 steer，
    // 交給 `acceptSteer`（命令真的呼叫 `steer` 時才拒）與 `acceptOpenTurn`（命令要改的域狀態會讓排程器自己開一輪時才拒，`/goal` 的建立／續上／改進行中的目標）。
    if (admissionClosed()) {
      if (method === SUBAGENT_SEND_METHOD) return serverClosing(envelope.id);
      if (method === 'run.start' && !threads.has(threadId)) return serverClosing(envelope.id);
    }
    if (isSubagentMethod(method)) {
      // 對單一背景子代理傳話、單獨停。
      //
      // - `subagent.interrupt`：**不經 `threadFor`**，同 `run.cancel`——host 是這條 thread 的 agent 的，沒建過的 thread 沒有任何
      //   常駐的背景子代理，不為了回「沒有」建一個 agent。
      // - `subagent.send`：**經 `threadFor`**。重啟之後 host 的編號表在記憶體裡沒了，冷的子代理要這條 thread 的 agent
      //   建起來、host 冷讀 root 日誌上的 `subagent/catalog`，才叫得醒。磁碟上沒有這條 thread 的
      //   不建——那時就是找不到，不為它建一個 agent。
      const existing = threads.get(threadId);
      let thread = existing === undefined ? undefined : await existing.catch(() => undefined);
      if (method === SUBAGENT_SEND_METHOD && options.threadOrganization?.isArchived(threadId)) {
        // 封存的會話不跑模型：人對背景子代理說話會開一輪，那是這條會話的後代在跑模型。
        return json(
          errorResponse(
            envelope.id,
            SUBAGENT_CLOSED,
            '這條會話已封存，背景子代理不收新的話；先取消封存',
          ),
        );
      }
      if (
        method === SUBAGENT_SEND_METHOD &&
        thread === undefined &&
        (await threadKnown(threadId))
      ) {
        const built = await threadOrError(threadId, envelope.id, undefined, 'full', principal);
        if (built instanceof Response) return built;
        thread = built;
      }
      return await handleSubagentCommand(thread?.background, method, envelope.id, body);
    }
    if (isDeliverableMethod(method)) {
      return handleDeliverableCommand(threadId, method, envelope.id, body);
    }
    if (isFeedbackMethod(method)) {
      // 評分與評語：**不經 `threadFor`**，同 `run.cancel`——評的是這條 thread 上已經出現過
      // 的回覆，沒開過的 thread 沒有東西可評，不為了回一個 target_not_found 建一個 agent。
      // **也不看 `slashInFlight` 與「還在跑」**：跑著、停在核准點都能評。
      const existing = threads.get(threadId);
      const thread = existing === undefined ? undefined : await existing.catch(() => undefined);
      return json(
        await feedbackResponse(thread, envelope.id, method, body, threadId, options.warn),
      );
    }
    if (method === 'thread.rename') {
      // 改名：要這條會話是活的，所以**經 `threadFor`**（先確認它存在，免得為一個不存在的 id 建 agent）。
      return handleRename(threadId, envelope.id, body, principal);
    }
    if (method === 'thread.fork') {
      // 分叉：讀來源**不經 `threadFor(來源)`**（活的讀記憶體、不在就冷讀），冷的來源不為它佔名額、不建 agent；
      // 只有子 thread 經 `threadFor`。
      return handleFork(threadId, envelope.id, body, principal);
    }
    if (method === 'thread.delete' || method === 'thread.restore') {
      // 刪除與復原：**不經 `threadFor`**，同釘選與封存——刪的是落盤的軌跡，為了刪一條把它建起來（連 MCP 子行程）是反的。
      return handleDeletion(threadId, envelope.id, method, principal);
    }
    if (isThreadManagementMethod(method)) {
      // 釘選與封存：**不經 `threadFor`**，同 `run.cancel`——整理的是一個 id 在兩個全域集合裡的位置，不是這條 thread
      // 的 agent；為了封存一條還沒開起來的 thread 把它建起來（連 MCP 子行程）是反的。
      return handleThreadOrganization(threadId, method, envelope.id, body, principal, signal);
    }
    const thread = await threadOrError(threadId, envelope.id, undefined, profile, principal);
    if (thread instanceof Response) return thread;
    if (thread.profile === 'embed') {
      const refused = embedThreadCommand(method, envelope.id, body);
      if (refused !== undefined) return refused;
    }
    if (isSubagentListMethod(method)) {
      // 可點名的子代理清單（契約在 `@nexus/wire` 的 `subagent-list.ts`）：經 `threadFor`——清單是這條 thread 的組裝的事實
      // （`task` 實際收的那份），web 打開一條 thread 才畫 `@` 選單。手搭的組裝沒有清單就回 `not_supported`，web 據這個碼把入口藏起來。
      if (thread.subagentKinds === undefined) {
        return json(errorResponse(envelope.id, 'not_supported', '這個組裝沒有可點名的子代理清單'));
      }
      return json(
        successResponse('subagent.list', envelope.id, {
          ok: true,
          value: {
            subagents: thread.subagentKinds.map(({ name, description }) => ({ name, description })),
          },
        }),
      );
    }
    if (isGoalMethod(method)) {
      // 暫停目標：經 `threadFor`（目標在這條 thread 的日誌上，冷的 thread 要先接回來）。**不看 `slashInFlight`，也不看
      // 「還在跑／停在核准點」**：跑著時按下去正是它的用途，當場中止那一輪由 pump 在目標變更上做（見 `ThreadPump.#stopRunForHostPause`）。
      return json(goalResponse(thread.goalControl, envelope.id, body));
    }
    if (isModelMethod(method)) {
      // 每會話模型選擇：經 `threadFor`——選擇記在這條 thread 的日誌裡，web 打開一條 thread 才畫模型座。
      // 沒有型錄的組裝（沒帶 `--live`）回 `not_supported`，web 據這個碼把模型座藏起來。
      return json(modelResponse(thread.modelSelection, envelope.id, method, body));
    }
    if (isPermissionMethod(method)) {
      // 權限組合目錄：整台共用的一份，掛在這條 thread 的組裝上讀（目錄在 `permission-presets` 的 `apply` 當下定了）。
      // 經 `threadFor`：web 打開一條 thread 才畫權限選單，那條 thread 的組裝本來就要建。沒有目錄的組裝（沒圍堵、那一列沒掛）
      // 回 `not_supported`，web 據這個碼把選單藏起來。
      if (thread.permissionPresets === undefined) {
        return json(
          errorResponse(
            envelope.id,
            'not_supported',
            '這個組裝沒有具名的權限組合（沒給 --workspace）',
          ),
        );
      }
      return json(
        successResponse('permission.catalog', envelope.id, {
          ok: true,
          value: { catalog: thread.permissionPresets.catalog() },
        }),
      );
    }
    if (isSkillMethod(method)) {
      // `/名字` 叫得出的技能：經 `threadFor`，同 `slash.list`——打 `/` 多半發生在第一句之前，沒開過的 thread 要為它建起來。
      // **不看「還在跑」、核准點與 `slashInFlight`**：它只讀，沒有東西可以跟誰賽跑。
      return json(
        await skillListResponse(thread.skillCatalog, envelope.id, threadId, options.warn),
      );
    }
    if (isSlashMethod(method)) {
      return handleSlash(thread, threadId, method, envelope.id, body, signal);
    }
    if (isQueueUpdateMethod(method)) {
      return handleQueueUpdate(thread.pump, envelope.id, body);
    }

    // **窄到上行那兩支**：路徑已經是 `UPLINK_METHODS` 之一（`isRpcMethod` 減掉斜線那兩支與
    // `run.cancel`），
    // 而封包的 method 剛剛跟路徑比對過。少了這個窄化，下面的 `input.respond` 分支面對的
    // 是整個 `Command` union——那裡面有八個我們從不收的 method。
    const command = body as Extract<Command, { method: UplinkMethod }>;
    const { pump } = thread;
    if (command.method === 'run.start') {
      const params = command.params;
      if (typeof params?.assistant_id !== 'string') {
        return json(errorResponse(command.id, 'invalid_argument', 'run.start 缺 assistant_id'));
      }
      // 客戶端的請求編號。**排在所有會「用掉東西」的檢查之前**：重送
      // 帶的是同一批附件收據，收據第一次就用掉了，晚一步查的話重送會先撞上「收據已用過」，而不是被認出來。
      const rawRequestId = (params as { request_id?: unknown }).request_id;
      if (
        rawRequestId !== undefined &&
        (typeof rawRequestId !== 'string' ||
          rawRequestId === '' ||
          rawRequestId.length > REQUEST_ID_MAX_LENGTH)
      ) {
        return json(
          errorResponse(
            command.id,
            'invalid_argument',
            `run.start 的 request_id 要是非空字串，至多 ${REQUEST_ID_MAX_LENGTH} 個字元`,
          ),
        );
      }
      const requestId = rawRequestId as string | undefined;
      // 使用者的時區：邊界上驗證並正規化（`UTC` 或 IANA `Area/Location`，別名退回正規名），不合法回 `invalid_argument` 並指名欄位，那句話不進佇列。
      // **排在重送認人之前**：不合法的輸入不論是不是重送都被擋下，不會因為編號收過就悄悄回原本那一件。
      const clientTimeZone = clientTimeZoneOf(
        command.id,
        'run.start',
        (params as { client_time_zone?: unknown }).client_time_zone,
      );
      if (clientTimeZone instanceof Response) return clientTimeZone;
      if (requestId !== undefined) {
        // 收過就回原本那一件的 `run_id`，不再排。**只比編號、不比內容**。回應形狀見 `findPromptRequest`
        // （`@nexus/core` 的 `inbox.ts`）：`run_id` 兼作佇列項目 id，畫面靠它對人。
        for (;;) {
          const seen = pump.findPromptRequest(requestId);
          if (seen !== undefined)
            return json(
              successResponse('run.start', command.id, { ok: true, value: { run_id: seen } }),
            );
          const pending = thread.promptRequestsInFlight.get(requestId);
          if (pending === undefined) break;
          // 同一個編號的第一個請求還在收（等附件）：等它落定。它進了佇列就是上面那個分支，被擋下（`undefined`）就輪到這一個。
          await pending;
        }
      }
      // 收尾中拒收：**排在去重之後**——窗前收過的那一筆重送已經在上面拿回原本的 `run_id`；排在 `promptRequestsInFlight.set` 之前，
      // 拒收不留任何痕跡。不合法的輸入在上面先擋，不論收不收尾都是同一個回應。
      if (admissionClosed()) return serverClosing(command.id);
      let settleRequest: ((runId: string | undefined) => void) | undefined;
      if (requestId !== undefined) {
        const inFlight = new Promise<string | undefined>((resolve) => (settleRequest = resolve));
        thread.promptRequestsInFlight.set(requestId, inFlight);
      }
      try {
        if (thread.slashInFlight) {
          // **擋的方向是雙向的。** 一次 `slash.run` 還在跑的時候起一輪，`/plan` 那格
          // pending intent 就會跟這一輪的 `beforeAgent` 賽跑——而那正是
          // `@nexus/plugin-plan-mode` 的偏離註記押著的那個前提（「命令一定跑在兩輪之間」）。
          return json(
            errorResponse(
              command.id,
              'invalid_argument',
              '這條 thread 正在跑一個斜線命令：等它回來再說下一句話',
            ),
          );
        }
        // **停在核准點時照收**。
        // 收下的這句進送出佇列，由 pump 停住，等中斷答完、那一輪收掉才跑（`ThreadPump.#nextIndex`）。
        // 附件：先驗形狀（便宜、不碰任何東西），收據與圖的收下留到最後——前面任何一道擋掉這句話時，收據不該被用掉。
        const parsedAttachments = attachmentsParam(command.id, 'run.start', params);
        if (parsedAttachments instanceof Response) return parsedAttachments;
        const promptAttachments = parsedAttachments;
        // 點名子代理：形狀與名字在這裡驗，**排在收下附件之前**——被擋下的話不該用掉收據。名字不在 `subagent.list` 的
        // 清單上就整句拒絕（那句話不進佇列），不悄悄收下文字、丟掉點名。
        const mention = mentionOf(
          command.id,
          thread.subagentKinds,
          thread.delegationTool,
          (params as { mention?: unknown }).mention,
        );
        if (mention instanceof Response) return mention;
        // 畫面情境：只有嵌入版開的 thread 收，同樣排在收下附件之前。
        const context = pageContextOf(
          command.id,
          thread.profile,
          (params as { context?: unknown }).context,
        );
        if (context instanceof Response) return context;
        // 宿主頁工具：只有嵌入版的 thread 收，同樣排在收下附件之前。
        const hostTools = hostToolsOf(
          command.id,
          thread.hostTools,
          (params as { host_tools?: unknown }).host_tools,
        );
        if (hostTools instanceof Response) return hostTools;
        const text = firstHumanText(params.input);
        if (text === undefined) {
          return json(
            errorResponse(command.id, 'invalid_argument', 'run.start 的 input 沒有可用的訊息'),
          );
        }
        // `@` 的會話要能用才收：網址壞、引用自己、超過三條、這條 thread 不收引用，都在這裡回錯，那句話不進佇列。
        const referenceError = referenceRejection(pump, command.id, text);
        if (referenceError !== undefined) return json(referenceError);
        // 太大的人話：同樣排在收下附件之前。
        const sizeError = sizeRejection(
          command.id,
          rootTurnContent(pump, text, { mention, context }),
        );
        if (sizeError !== undefined) return json(sizeError);
        // 送出模式：我們加在協定 `RunStartParams` 上的一格，見 `@nexus/wire` 的 `RunStartCommand`。省略就是排隊。
        const mode = (params as { mode?: unknown }).mode;
        if (mode !== undefined && !(RUN_START_MODES as readonly unknown[]).includes(mode)) {
          return json(
            errorResponse(command.id, 'invalid_argument', 'run.start 的 mode 要是 queue 或 steer'),
          );
        }
        const undeclared = declarationRejection(command.id, 'run.start', params);
        if (undeclared !== undefined) return json(undeclared);
        // **`run_id` 就是這一件在送出佇列裡的 id**：畫面據它對上自己送出的那一句（推送裡的 `claimed.id`，插話是
        // `claimedNextStep` 裡的那一件）。插話在這一輪不收時退成排隊，由 pump 決定，這裡不分。
        const runId = crypto.randomUUID();
        let admitted: readonly AttachmentRef[] = [];
        if (promptAttachments.length > 0) {
          const outcome = await admitAttachmentsCore(thread, threadId, promptAttachments);
          if (outcome.kind === 'rejected') {
            return json(errorResponse(command.id, outcome.code, outcome.message));
          }
          // **准入的 `await` 回來之後再查一次**：等附件的那段時間
          // 收尾可能開始了。收據已經用掉，放回去，使用者稍後重送不必重傳。
          if (admissionClosed()) {
            outcome.restore();
            return serverClosing(command.id);
          }
          admitted = outcome.attachments;
        }
        start(pump, {
          kind: 'message',
          text,
          id: runId,
          ...(requestId === undefined ? {} : { requestId }),
          ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
          ...(mode === 'steer' ? { steer: true as const } : {}),
          ...(admitted.length > 0 && { attachments: admitted }),
          ...(mention !== undefined && { mention }),
          ...(context !== undefined && { context }),
          ...(hostTools !== undefined && { hostTools }),
        });
        return json(
          successResponse('run.start', command.id, { ok: true, value: { run_id: runId } }),
        );
      } finally {
        // 進了佇列就查得到它的 `run_id`；被任何一道擋下就是 `undefined`，等著的重送自己重新判。
        if (requestId !== undefined) {
          thread.promptRequestsInFlight.delete(requestId);
          settleRequest?.(pump.findPromptRequest(requestId));
        }
      }
    }

    const params = command.params;
    if (params !== null && typeof params === 'object' && 'responses' in params) {
      // 協定的批次形（一次回答同一個 checkpoint 上的多個中斷）。同一輪確實會有多顆
      // 中斷，但**一顆一個 resume**（基座逐 task 派送，見 `thread-pump.ts` 的
      // `PumpInput.interruptId`），逐顆送就夠了，所以這個形狀明著不收。
      return json(
        errorResponse(command.id, 'not_supported', '這一版只收單一 interrupt 的 input.respond'),
      );
    }
    if (typeof params?.interrupt_id !== 'string') {
      return json(errorResponse(command.id, 'invalid_argument', 'input.respond 缺 interrupt_id'));
    }
    // **逐 id 認領，認不得就退回。** 基座只認「有沒有中斷掛著」、不比對 id，實測拿掉這一道之後一個**完全不存在**的
    // interrupt_id 照樣把掛著的那顆核准掉，工具真的跑了。同一輪多顆時，「不是最後那顆」不等於「不存在」——
    // 第一顆是認得的，回答它是對的。
    //
    // **`no_such_interrupt` 只看收到的這一刻**：id 不在 pump 掛著的那些
    // 裡就退，兩個 agent loop 一樣。涵蓋從來沒有過的 id、答過或已經收回的（停止、宿主頁逾時、系統代答）、行程重啟過（掛著的只在
    // 記憶體裡）、同一輪多顆而答的不是其中任何一顆。不當成答過了而靜靜回成功：答覆沒有被誰收下，畫面要知道。
    const pending = pump.pendingFor(params.interrupt_id);
    if (pending === undefined) {
      return json(
        errorResponse(
          command.id,
          'no_such_interrupt',
          pump.awaitingInput
            ? `interrupt_id "${params.interrupt_id}" 不在這條 thread 掛著的那些中斷裡`
            : '這條 thread 上沒有等著回答的中斷',
        ),
      );
    }
    const decisions = (params.response as { decisions?: unknown } | null)?.decisions;
    if (
      pending.actionCount > 0 &&
      (!Array.isArray(decisions) || decisions.length !== pending.actionCount)
    ) {
      // 基座逐 index 把決定配到被中斷的工具呼叫上，長度不符當場拋——線上就是一顆
      // `lifecycle failed / root`，整條 thread 死在一個客戶端的 bug 上。擋在這裡。
      return json(
        errorResponse(
          command.id,
          'invalid_argument',
          `這顆中斷要 ${pending.actionCount} 筆決定，收到 ${Array.isArray(decisions) ? decisions.length : 0} 筆`,
        ),
      );
    }
    if (pending.hostTool === true) {
      // 宿主頁工具：形狀不對就在這裡退回，那顆中斷照樣掛著，宿主頁可以再回一次。超過上限的照收，由工具交回模型。
      const problem = hostToolResponseProblem(params.response);
      if (problem !== undefined) {
        return json(errorResponse(command.id, 'invalid_argument', problem));
      }
    }
    if (pending.elicitation !== undefined) {
      // MCP 反問：回覆要能翻成 adapter 的 `{ responses }`。翻不動就在這裡退回，**不是**讓 `start` 吞掉 pump 的拒絕——
      // 那樣呼叫端拿到成功、卡片卻原地不動。
      try {
        answerElicitation(pending.elicitation, params.response);
      } catch (error: unknown) {
        return json(errorResponse(command.id, 'invalid_argument', errorMessage(error)));
      }
    }
    const undeclared = declarationRejection(command.id, 'input.respond', params);
    if (undeclared !== undefined) return json(undeclared);
    start(pump, {
      kind: 'resume',
      interruptId: params.interrupt_id,
      response: params.response,
    });
    return json(
      successResponse('input.respond', command.id, { ok: true, value: { accepted: true } }),
    );
  }

  /**
   * 斜線命令的發派面。**「發派面明文保證序列」就是這幾行。**
   *
   * REPL 那條線上的序列性是 readline 白送的（一行一輪，`execute` 回來之前不會有第二
   * 行），而 `@nexus/plugin-plan-mode` 的偏離註記正是押在那件事上：「命令一定跑在兩輪
   * 之間」。**web 不是序列的 REPL**——命令可以在 run 飛在半空時到，也可以在 thread 停
   * 在核准點時到，還可以兩個分頁同時到。所以三道都在這裡明著擋，而不是排隊：排隊會讓
   * `/plan` 的 pending intent 跟飛行中那一輪的 `beforeAgent` 賽跑，等於把一個已經標過
   * 的偏離再擴大一次。
   *
   * `slash.list` 不受這三道管：它只讀，沒有東西可以跟誰賽跑。
   */
  async function handleSlash(
    thread: ThreadState,
    threadId: string,
    method: SlashMethod,
    id: number,
    body: unknown,
    signal: AbortSignal,
  ): Promise<Response> {
    if (method === 'slash.list') {
      const value: SlashListResult = { commands: thread.commands.list() };
      return json(successResponse('slash.list', id, { ok: true, value }));
    }

    const params = (body as { params?: { line?: unknown } }).params;
    if (typeof params?.line !== 'string') {
      return json(errorResponse(id, 'invalid_argument', 'slash.run 缺 line'));
    }
    const promptAttachments = attachmentsParam(id, 'slash.run', params);
    if (promptAttachments instanceof Response) return promptAttachments;
    // **忙的時候放行的呼叫**：命令用 `runWhileBusy` 宣告了這一次呼叫的完整字面值才算（`/goal pause`），依這次呼叫判斷，
    // 不是依整個命令。放行只放過下面「停在核准點」與「還在跑」兩道閘；`slashInFlight`（命令與命令之間的序列性）照擋。
    // `/plan` 等其餘命令不宣告，所以「命令一定跑在兩輪之間」這個前提對它們成立。
    const busyAllowed = runsWhileBusy(thread.commands, params.line);
    if (thread.pump.awaitingInput && !busyAllowed) {
      return json(
        errorResponse(
          id,
          'invalid_argument',
          '這條 thread 停在核准點：先用 input.respond 回答它，再打斜線命令',
        ),
      );
    }
    if (thread.pump.running && !busyAllowed) {
      return json(
        errorResponse(id, 'invalid_argument', '這條 thread 正在跑：等這一輪跑完再打斜線命令'),
      );
    }
    // 這一次是不是在忙的時候執行：是的話執行器讓 `steer` 拋錯（宣告過的呼叫不該 steer）。
    const executedWhileBusy = thread.pump.agentRunning;
    if (thread.slashInFlight) {
      // 兩個分頁同時打。放行的話兩次執行會在日誌裡交錯（見 `createCommandExecutor` 的檔頭）。
      return json(
        errorResponse(id, 'invalid_argument', '這條 thread 上已經有一個斜線命令在跑：等它回來'),
      );
    }
    const undeclared = declarationRejection(id, 'slash.run', params);
    if (undeclared !== undefined) return json(undeclared);

    thread.slashInFlight = true;
    try {
      // **取消訊號就是發派它的那次請求的**：瀏覽器關掉分頁，這次執行也就沒有人要了。
      // 附件：交給執行器，**命令宣告收附件之後它才呼叫 `admit`**——不收附件的命令、不是命令的一行，都不碰收據與儲存。
      const execution = await thread.executor.execute(
        params.line,
        signal,
        promptAttachments.length === 0
          ? undefined
          : {
              admit: async () => {
                const outcome = await admitAttachmentsCore(thread, threadId, promptAttachments);
                if (outcome.kind === 'rejected')
                  throw new CommandAttachmentRejected(outcome.message);
                return { attachments: outcome.attachments, rollback: outcome.restore };
              },
            },
        { busy: executedWhileBusy },
      );
      if (execution === undefined) {
        // 語法不符或名字不認得。**日誌裡一個字都沒有**（執行器保證），線上也不是錯誤
        // ——封包是好的，只是那一行不是命令。
        return json(
          successResponse('slash.run', id, {
            ok: true,
            value: { kind: 'unknown' } satisfies SlashRunResult,
          }),
        );
      }
      const { commandId, result, steers } = execution;
      // **`command/done` 已經寫完了才開這一輪**（`CommandInvocation.steer` 的時刻承諾）：日誌上 `command/run` → `command/done`
      // 的配對先完整收掉，才有 `turn/start`。`slashInFlight` 這時還沒放，但它只擋斜線命令，不擋 `pump.submit`。
      // 每句一件、進送出佇列，順序就是命令呼叫 `steer` 的順序。
      for (const { text, attachments } of steers)
        start(thread.pump, {
          kind: 'message',
          text,
          id: crypto.randomUUID(),
          ...(attachments !== undefined && { attachments }),
        });
      return json(
        successResponse('slash.run', id, {
          ok: true,
          value:
            result.kind === 'success'
              ? ({
                  kind: 'success',
                  command_id: commandId,
                  ...(result.text === undefined ? {} : { text: result.text }),
                } satisfies SlashRunResult)
              : ({
                  kind: 'error',
                  command_id: commandId,
                  text: result.text,
                } satisfies SlashRunResult),
        }),
      );
    } catch (error) {
      // 收尾中：命令要 steer 起一輪、或要改出一個會讓排程器開一輪的狀態，被 `acceptSteer`／`acceptOpenTurn` 擋下。線上是 wire 錯誤碼，不是 `kind: 'error'` 的命令結果——
      // 日誌那側照舊落定成一對 `command/run`／`command/done`（`error`），沒有 `turn/start`，也沒有任何域被動到。
      if (error instanceof ServerClosingError) return serverClosing(id);
      // handler 自己拋的，或執行前後被中止。**日誌那側已經落定成一顆 `kind: 'error'` 的
      // `command/done`**（執行器在往外拋之前就寫完了），所以線上跟前一種形狀一樣——
      // 少的只有 `command_id`，理由見 `SlashRunResult`。
      return json(
        successResponse('slash.run', id, {
          ok: true,
          value: { kind: 'error', text: errorMessage(error) } satisfies SlashRunResult,
        }),
      );
    } finally {
      thread.slashInFlight = false;
    }
  }

  /**
   * 起一輪，然後**立刻**回。上行的回應是收件回條，不是「跑完了」——跑出來的東西
   * 走下行。這一輪炸掉的話原因已經以 `lifecycle failed` 上了線，這裡只負責不讓它
   * 變成 unhandled rejection。
   *
   * **射程只有 `submit` 回的這一顆。** 基座 v3 投影裡那些沒人讀的 promise（工具本體拋錯時 reject）
   * 不經過這裡，由 `ThreadPump` 在拿到 run 物件時標掉。
   */
  function start(pump: ThreadPump, input: Parameters<ThreadPump['submit']>[0]): string {
    void pump.submit(input).catch(() => undefined);
    return crypto.randomUUID();
  }

  /** 這句話裡的引用收不收：不收就是一則 `invalid_argument`，帶 {@link SessionReferenceError} 的說法。 */
  function referenceRejection(pump: ThreadPump, id: number | null, text: string) {
    try {
      pump.referencedText(text);
      return undefined;
    } catch (error: unknown) {
      if (!(error instanceof SessionReferenceError)) throw error;
      return errorResponse(id, 'invalid_argument', `${error.code}: ${error.message}`);
    }
  }

  /**
   * 這句話太不太大：只在 `native` 下量，量的是進圖的那一則。
   * 不收就是一則 `invalid_argument`。
   *
   * @param content - root 的話（`run.start`、`queue.update` 的 edit）是 {@link rootTurnContent} 組出來的；`subagent.send` 不展開
   *   引用、不帶附件，進背景子代理的那則就是原文。
   */
  function sizeRejection(id: number | null, content: ReturnType<typeof userContent>) {
    if (options.agentLoop !== 'native') return undefined;
    const rejection = humanMessageRejection(content as never);
    return rejection === undefined ? undefined : errorResponse(id, 'invalid_argument', rejection);
  }

  /**
   * root 收下的那句話進圖的內容：引用換成 `@標題` 之後的字，與附件、點名、情境一起經 `userContent` 組出來。附件在那裡是參照
   * 區塊、不算字，所以 `run.start` 在收下附件之前量也一樣。引用要先經 {@link referenceRejection} 驗過，否則拋
   * `SessionReferenceError`。
   */
  function rootTurnContent(
    pump: ThreadPump,
    text: string,
    extras: {
      readonly attachments?: readonly AttachmentRef[];
      readonly mention?: SubagentMentionRef | undefined;
      readonly context?: PageContextRef | undefined;
    },
  ): ReturnType<typeof userContent> {
    return userContent(
      pump.referencedText(text).text,
      extras.attachments,
      extras.mention,
      extras.context,
    );
  }

  /**
   * `subagent.send`／`subagent.interrupt`。語意與錯誤碼見
   * `SUBAGENT_SEND_METHOD`。**授權就是進得到這裡的會話認證**：host 只認得這條 thread 自己派出去的編號，所以「只能對直接
   * parent 派出去的子代理動手」是結構保證，這裡不另做一道。
   */
  async function handleSubagentCommand(
    background: BackgroundSubagentControl | undefined,
    method: 'subagent.send' | 'subagent.interrupt',
    id: number,
    body: unknown,
  ): Promise<Response> {
    const params = (body as { params?: unknown }).params as
      | { run_id?: unknown; text?: unknown; client_time_zone?: unknown; message_id?: unknown }
      | null
      | undefined;
    if (typeof params?.run_id !== 'string' || params.run_id === '') {
      return json(errorResponse(id, 'invalid_argument', `${method} 缺 run_id`));
    }
    const accepted = () =>
      json(successResponse(method, id, { ok: true, value: { accepted: true } }));
    if (method !== SUBAGENT_SEND_METHOD) {
      background?.interrupt(params.run_id);
      return accepted();
    }
    // **不展開 `@` 引用**——那是 `run.start`
    // 的事，傳給子代理的是原文。
    if (typeof params.text !== 'string' || params.text.trim() === '') {
      return json(errorResponse(id, 'invalid_argument', `${method} 要有非空白的 text`));
    }
    // 使用者的時區：選填，驗證與正規化同 `run.start`（共用 `@nexus/wire` 的 `canonicalClientTimeZone`）。**排在「有沒有這個背景
    // 子代理」之前**：不合法的輸入不論編號對不對都被擋下，不讓呼叫端靠回應的差別試探編號。
    const clientTimeZone = clientTimeZoneOf(id, method, params.client_time_zone);
    if (clientTimeZone instanceof Response) return clientTimeZone;
    // 客戶端給這一句的編號：選填，格式同 `run.start` 的 `request_id`，但不拿來去重。
    const messageId = params.message_id;
    if (
      messageId !== undefined &&
      (typeof messageId !== 'string' ||
        messageId === '' ||
        messageId.length > REQUEST_ID_MAX_LENGTH)
    ) {
      return json(
        errorResponse(
          id,
          'invalid_argument',
          `${method} 的 message_id 要是非空字串，至多 ${REQUEST_ID_MAX_LENGTH} 個字元`,
        ),
      );
    }
    // 太大的人話：跟 `run.start` 同一道，同樣只在 `native` 下擋；也排在找編號之前。
    const sizeError = sizeRejection(id, params.text);
    if (sizeError !== undefined) return json(sizeError);
    if (background === undefined) {
      return json(errorResponse(id, SUBAGENT_NOT_FOUND, `沒有編號 ${params.run_id} 的背景子代理`));
    }
    // 上面那道閘在 `threadFor` 之前，而冷的 thread 在這條路上要先建 agent（`await`）：窗可能在建的期間才開。投遞之前再查一次，
    // 同 `run.start` 在准入 `await` 之後的第二次檢查。
    if (admissionClosed()) return serverClosing(id);
    try {
      // 冷的先接回來再投遞；已常駐的立刻過。
      await background.sendFromUser(params.run_id, params.text, clientTimeZone, messageId);
    } catch (error) {
      if (!(error instanceof BackgroundSubagentError)) throw error;
      // 叫醒本身失敗（租約被別的行程握著、日誌壞了……）沒有專屬的碼：它不是「找不到」「名額滿」「已關閉」，原因進日誌。
      if (error.code === 'resume-failed') {
        return json(
          errorResponse(
            id,
            'unknown_error',
            withheldReason(options.warn, '子代理叫不醒', `[子代理] run ${params.run_id}`, error),
          ),
        );
      }
      const code =
        error.code === 'not-found'
          ? SUBAGENT_NOT_FOUND
          : error.code === 'at-capacity'
            ? SUBAGENT_AT_CAPACITY
            : SUBAGENT_CLOSED;
      return json(errorResponse(id, code, error.message));
    }
    return accepted();
  }

  /**
   * 改或刪送出佇列裡排著的一件（`queue.update`）。
   *
   * **經 `threadFor`**，不學 `run.cancel` 那種「沒建過就當沒有」：重啟之後停住的佇列就在一條還沒建的 thread 上——不接回來的話它改不動。**也不看
   * `slashInFlight` 與 `awaitingInput`**：跑著、停在核准點、停住時都能改能刪。
   */
  function handleQueueUpdate(pump: ThreadPump, id: number, body: unknown): Response {
    const params = (body as { params?: unknown }).params as
      { item_id?: unknown; action?: { kind?: unknown; text?: unknown } | null } | null | undefined;
    if (typeof params?.item_id !== 'string') {
      return json(errorResponse(id, 'invalid_argument', 'queue.update 缺 item_id'));
    }
    const kind = params.action?.kind;
    let action: QueueAction;
    if (kind === 'steer') {
      // 排著的那一件改成插話，見 `ThreadPump.updateQueue`。
      action = { kind: 'steer' };
    } else if (kind === 'remove') {
      action = { kind: 'remove' };
    } else if (kind === 'edit') {
      const text = params.action?.text;
      if (typeof text !== 'string' || text.trim() === '') {
        return json(errorResponse(id, 'invalid_argument', 'queue.update 的 edit 要有非空白的文字'));
      }
      const referenceError = referenceRejection(pump, id, text);
      if (referenceError !== undefined) return json(referenceError);
      // 改過的字配上那一件原本的附件、點名與情境量；找不到那一件就交給下面回 `not-found`。
      const queued = [...pump.inbox, ...pump.nextStep].find((item) => item.id === params.item_id);
      const sizeError =
        queued === undefined ? undefined : sizeRejection(id, rootTurnContent(pump, text, queued));
      if (sizeError !== undefined) return json(sizeError);
      action = { kind: 'edit', text };
    } else {
      return json(
        errorResponse(id, 'invalid_argument', 'queue.update 的 action 要是 edit、remove 或 steer'),
      );
    }
    const undeclared = declarationRejection(id, 'queue.update', params);
    if (undeclared !== undefined) return json(undeclared);
    const outcome = pump.updateQueue(params.item_id, action);
    if (outcome === 'not-found') {
      return json(
        errorResponse(id, QUEUE_ITEM_NOT_FOUND, `"${params.item_id}" 已經不在送出佇列裡`),
      );
    }
    if (outcome === 'steer-unavailable') {
      return json(
        errorResponse(
          id,
          STEER_UNAVAILABLE,
          `"${params.item_id}" 現在不能改成插話：這一輪不收插話了，或它已經是插話`,
        ),
      );
    }
    return json(successResponse('queue.update', id, { ok: true, value: { accepted: true } }));
  }

  /**
   * {@link WireHandlerOptions.isSubagentSession} 的包裝：沒給當「不是」；冷讀拋了也當「不是」，**但記一行 warn**——
   * 這條路徑是 `run.cancel` 的閘，讀不了就放行等於閘沒擋住，管理者得知道。放行是因為取消本來就是無害的請求
   * （對不存在的 id 也回受理），讀不了 header 不該連帶讓正常的取消失敗。
   */
  async function asSubagentSession(threadId: string): Promise<boolean> {
    try {
      return (await options.isSubagentSession?.(threadId)) ?? false;
    } catch (error: unknown) {
      options.warn?.(
        `run.cancel 查不了 "${threadId}" 是不是子代理會話（${errorMessage(error)}），當作不是、照常處理`,
      );
      return false;
    }
  }

  /** 這條會話存不存在：這個行程裡開過的，或落盤的。落盤那一半見 {@link WireHandlerOptions.storedThreadKnown}。 */
  async function threadKnown(threadId: string): Promise<boolean> {
    if (threads.has(threadId)) return true;
    return (await options.storedThreadKnown?.(threadId)) ?? false;
  }

  /**
   * 這條會話現在還有什麼在跑（封存沒帶 `stopActivity` 時問）。**只看建好的**（`ready`）：還在建的 thread 還沒有任何一輪；
   * 沒建過的（重啟之後只在磁碟上的）更沒有。`turn` 含停在等人回答與排著而沒被停住的輸入（`ThreadPump.agentRunning`）。
   */
  function activityOf(threadId: string): ThreadActivityKind[] {
    const thread = ready.get(threadId);
    if (thread === undefined) return [];
    const kinds: ThreadActivityKind[] = [];
    if (thread.pump.agentRunning) kinds.push('turn');
    if (thread.background?.hasRunning() === true) kinds.push('subagent');
    return kinds;
  }

  /**
   * 封存帶 `stopActivity`：封存已經寫下去之後，請這條會話的工作停下，**走使用者自己按停止的那幾條路**——這一輪合作式中止
   * （停在核准點的收回）、背景子代理全部中斷並暫停。不等停穩。
   */
  function stopActivityOf(threadId: string): void {
    const thread = ready.get(threadId);
    if (thread === undefined) return;
    thread.pump.cancel();
    thread.background?.interruptAll();
  }

  /**
   * `thread.pin`／`unpin`／`archive`／`unarchive`。回應的形狀見
   * `@nexus/wire` 的 `thread-management.ts`：業務失敗走成功回應的 `{ ok: false, error }`，`not_supported` 只給「這台 server 沒接」。
   */
  async function handleThreadOrganization(
    threadId: string,
    method: Exclude<
      ThreadManagementMethod,
      'thread.rename' | 'thread.fork' | 'thread.delete' | 'thread.restore'
    >,
    id: number,
    body: unknown,
    principal: WirePrincipal,
    signal: AbortSignal,
  ): Promise<Response> {
    const organization = options.threadOrganization;
    if (organization === undefined) {
      return json(
        errorResponse(
          id,
          'not_supported',
          '這台 server 沒有接釘選與封存的存放處（沒落盤：清單上 session-persistence 那一列沒掛上）',
        ),
      );
    }
    try {
      switch (method) {
        case 'thread.pin':
          await organization.pin(threadId, () => threadKnown(threadId));
          return json(
            successResponse('thread.pin', id, {
              ok: true,
              value: {
                pinnedThreadIds: await visibleIds(
                  principal,
                  [...organization.pinnedThreadIds],
                  signal,
                ),
              },
            }),
          );
        case 'thread.unpin':
          await organization.unpin(threadId);
          return json(
            successResponse('thread.unpin', id, {
              ok: true,
              value: {
                pinnedThreadIds: await visibleIds(
                  principal,
                  [...organization.pinnedThreadIds],
                  signal,
                ),
              },
            }),
          );
        case 'thread.archive': {
          const params = (body as { params?: unknown }).params;
          const stopActivity =
            typeof params === 'object' && params !== null
              ? (params as { stopActivity?: unknown }).stopActivity
              : undefined;
          if (stopActivity !== undefined && typeof stopActivity !== 'boolean') {
            return json(
              errorResponse(id, 'invalid_argument', 'thread.archive 的 stopActivity 要是布林'),
            );
          }
          await organization.archive(threadId, {
            ...(stopActivity === true && { stopActivity: true }),
            known: () => threadKnown(threadId),
            activity: () =>
              options.threadActivityElsewhere?.activity(threadId) ?? activityOf(threadId),
            stop: () => options.threadActivityElsewhere?.stop(threadId) ?? stopActivityOf(threadId),
            warn: (message) => options.warn?.(message),
          });
          return json(
            successResponse('thread.archive', id, {
              ok: true,
              value: {
                archivedThreadIds: await visibleIds(
                  principal,
                  [...organization.archivedThreadIds],
                  signal,
                ),
              },
            }),
          );
        }
        case 'thread.unarchive':
          await organization.unarchive(threadId);
          return json(
            successResponse('thread.unarchive', id, {
              ok: true,
              value: {
                archivedThreadIds: await visibleIds(
                  principal,
                  [...organization.archivedThreadIds],
                  signal,
                ),
              },
            }),
          );
      }
    } catch (error) {
      if (error instanceof ThreadUnknownError) {
        return json(
          successResponse(`thread.${error.operation}` as const, id, {
            ok: false,
            error: { code: 'thread_not_found' },
          }),
        );
      }
      if (error instanceof ThreadArchivedPinError) {
        return json(
          successResponse('thread.pin', id, { ok: false, error: { code: 'thread_archived' } }),
        );
      }
      if (error instanceof ThreadActiveError) {
        return json(
          successResponse('thread.archive', id, {
            ok: false,
            error: { code: 'thread_active', activity: [...error.activity] },
          }),
        );
      }
      // 寫不進去、儲存體讀不動：這條線收不了，不是業務失敗。
      return json(
        errorResponse(
          id,
          'unknown_error',
          withheldReason(
            options.warn,
            '釘選與封存沒做成',
            `[thread] "${threadId}" 釘選與封存沒做成`,
            error,
          ),
        ),
      );
    } finally {
      announceOrganization(organization);
    }
  }

  function announceOrganization(organization: ThreadOrganization): void {
    const archived = [...organization.archivedThreadIds];
    if (!sameIds(announcedSets.archived, archived)) {
      announcedSets.archived = archived;
      feed.announce({ type: 'archived', archivedThreadIds: archived });
    }
    const pinned = [...organization.pinnedThreadIds];
    if (!sameIds(announcedSets.pinned, pinned)) {
      announcedSets.pinned = pinned;
      feed.announce({ type: 'pinned', pinnedThreadIds: pinned });
    }
  }

  /**
   * `thread.rename`：
   * 標題正規化，追加成這條會話日誌上的一顆 `session/title`（`source: user`，**釘住**），回受理後的標題與事件的 `seq`；
   * 正規化完是空的 → `title_invalid`（成功回應裡的業務失敗，標題不變）。
   *
   * 要這條會話**活著**：「活著」是 `threadFor`（只在磁碟上的會重開）。不存在 → `thread_not_found`。
   * 寫在日誌上，所以沒落盤的 server 上改名只活到這個行程結束，同這個 server 上其他所有日誌事件。
   */
  async function handleRename(
    threadId: string,
    id: number,
    body: unknown,
    principal: WirePrincipal,
  ): Promise<Response> {
    const params = (body as { params?: unknown }).params;
    const title =
      typeof params === 'object' && params !== null
        ? (params as { title?: unknown }).title
        : undefined;
    if (typeof title !== 'string') {
      return json(errorResponse(id, 'invalid_argument', 'thread.rename 的 title 要是字串'));
    }
    if (!(await threadKnown(threadId))) {
      return json(
        successResponse('thread.rename', id, { ok: false, error: { code: 'thread_not_found' } }),
      );
    }
    const thread = await threadOrError(threadId, id, undefined, 'full', principal);
    if (thread instanceof Response) return thread;
    try {
      const accepted = renameThreadTitle(
        thread.pump.sessionLog,
        title,
        threadTitleLimits.maxTitleBytes ?? DEFAULT_THREAD_TITLE_MAX_TITLE_BYTES,
      );
      // 回之前排空批次窗口：會話列表讀磁碟，不排空的話改名回來之後立刻列，還是舊標題。排空失敗不算改名失敗：記憶體裡已經改了，事件留著，下一次排空時重試。
      try {
        await thread.flushPending();
      } catch (error: unknown) {
        options.warn?.(`[thread] "${threadId}" 改名之後排空失敗：${errorChain(error)}`);
      }
      return json(successResponse('thread.rename', id, { ok: true, value: accepted }));
    } catch (error) {
      if (error instanceof ThreadTitleInvalidError) {
        return json(
          successResponse('thread.rename', id, {
            ok: false,
            error: { code: 'title_invalid', message: error.message },
          }),
        );
      }
      return json(
        errorResponse(
          id,
          'unknown_error',
          withheldReason(options.warn, '改名沒做成', `[thread] "${threadId}" 改名沒做成`, error),
        ),
      );
    }
  }

  /**
   * 讀一條 thread 現在的樣子（分叉的來源；搜尋不經這裡，它不等、不排空，見 `liveThreads`）：**活的讀記憶體，不在就冷讀**。不能一律冷讀：落盤有批次窗口，冷讀會缺尾巴。
   *
   * **不經 `threadFor`**：冷的來源不為它建 agent、不佔名額。還在建的等它建好再讀記憶體；正在撤的等撤完再冷讀（撤的時候會排空到磁碟）。
   * header 一律讀磁碟那一份（活的 thread 在記憶體裡沒有 header）；一份還沒實體化的活 thread（剛開、第一次 flush 之前）先排空再讀。
   *
   * @returns header 與事件；看不到這條（不存在、子代理的會話、別的 `cwd`）是 `undefined`。
   * @throws 磁碟讀不了（壞檔、版本太新），或排空失敗。
   */
  async function observeThread(
    threadId: string,
    readStored: (threadId: string) => Promise<ColdStoredSession | undefined>,
  ): Promise<
    | {
        readonly header: StoredSessionHeader;
        readonly storedFormatVersion: number;
        readonly events: readonly SessionEvent[];
        readonly live?: ThreadState;
      }
    | undefined
  > {
    const retiring = closing.get(threadId);
    if (retiring !== undefined) await retiring.catch(() => undefined);
    // 等完收尾之後再查一次：刪除中或已刪的，當成沒有這條。
    if ((await options.deletionGate?.hiddenReason(threadId)) !== undefined) return undefined;
    const building = threads.get(threadId);
    const live = building === undefined ? undefined : await building.catch(() => undefined);
    let stored = await readStored(threadId);
    if (live === undefined) return stored;
    if (stored === undefined) {
      await live.pump.sessions.flush(live.pump.sessionLog);
      stored = await readStored(threadId);
      if (stored === undefined) return undefined;
    }
    return { ...stored, events: live.pump.sessionLog.events, live };
  }

  /**
   * 分叉（`thread.fork`）：把指名那一輪（含）之前的對話複製成一條新 thread。
   *
   * 判斷的順序：
   * 1. 沒有落盤 → `not_supported`；
   * 2. 參數 → `invalid_argument`；
   * 3. 讀來源，看不到 → `thread_not_found`；
   * 4. 換算切點，分不出去 → `fork_unavailable`（**排在名額之前**：同一個請求的結果不隨負載變）；
   * 5. 子 thread 經 `threadFor` 建：名額滿 → `thread_at_capacity`（協定層），佔位與建失敗的釋放都在 `threadFor`；
   * 6. **登記之前排空子 thread 的日誌**（在 `threadFor` 裡）：seed 在這一刻才實體化成檔，
   *    回傳之後重啟也還在。組裝失敗時沒有任何東西落盤；寫不進去就收掉、不登記，回 `unknown_error`。
   */
  async function handleFork(
    sourceId: string,
    id: number,
    body: unknown,
    principal: WirePrincipal,
  ): Promise<Response> {
    // 對話行程只放一條 thread，不在這裡建子 thread：前台經內部路由向來源要 seed（`fork-seed`），另起一個行程交給它建（`fork-adopt`）。
    if (options.boundThread !== undefined) {
      return json(
        errorResponse(id, 'not_supported', '對話行程不在自己這裡分叉：新 thread 要另起一個行程'),
      );
    }
    const source = await forkSourceOf(sourceId, id, body);
    if ('answer' in source) return json(source.answer);
    const childId = options.newThreadId?.() ?? randomUUID();
    const child = await threadOrError(childId, id, source.fork, 'full', principal);
    if (child instanceof Response) return child;
    return json(successResponse('thread.fork', id, { ok: true, value: { threadId: childId } }));
  }

  async function flushSourceBeforeSeed(
    sourceId: string,
    live: ThreadState | undefined,
  ): Promise<void> {
    try {
      await live?.pump.sessions.flush(live.pump.sessionLog);
    } catch (error: unknown) {
      withheldReason(
        options.warn,
        '分叉前排空沒做成',
        `[thread] "${sourceId}" 分叉前排空沒做成，照舊分叉`,
        error,
      );
    }
  }

  /** 分叉的第 1 到 4 步：分得出去回子 thread 的 seed，分不出去回要回給客戶端的那一份。 */
  async function forkSourceOf(
    sourceId: string,
    id: number,
    body: unknown,
  ): Promise<{ readonly fork: ThreadForkSeed } | { readonly answer: unknown }> {
    const readStored = options.readStoredThread;
    if (readStored === undefined) {
      return {
        answer: errorResponse(
          id,
          'not_supported',
          '這台 server 的會話日誌只在記憶體裡（沒接落盤），沒有可以分叉的東西',
        ),
      };
    }
    const params = (body as { params?: unknown }).params;
    const messageId =
      typeof params === 'object' && params !== null
        ? (params as { messageId?: unknown }).messageId
        : undefined;
    if (typeof messageId !== 'string' || messageId === '') {
      return {
        answer: errorResponse(id, 'invalid_argument', 'thread.fork 的 messageId 要是非空字串'),
      };
    }
    let source: Awaited<ReturnType<typeof observeThread>>;
    try {
      source = await observeThread(sourceId, readStored);
    } catch (error: unknown) {
      return {
        answer: errorResponse(
          id,
          'unknown_error',
          withheldReason(
            options.warn,
            '分叉的來源讀不出來',
            `[thread] "${sourceId}" 分叉的來源讀不出來`,
            error,
          ),
        ),
      };
    }
    if (source === undefined) {
      return {
        answer: successResponse('thread.fork', id, {
          ok: false,
          error: { code: 'thread_not_found' },
        }),
      };
    }
    const boundary = forkBoundaryOf(source.events, messageId);
    if (boundary === undefined) {
      return {
        answer: successResponse('thread.fork', id, {
          ok: false,
          error: { code: 'fork_unavailable' },
        }),
      };
    }
    await flushSourceBeforeSeed(sourceId, source.live);
    const { header, storedFormatVersion } = source;
    const eventsBeforeV58 = carriedEventsBeforeV58(
      { storedFormatVersion, eventsBeforeV58: header.eventsBeforeV58 },
      boundary + 1,
    );
    return {
      fork: {
        sourceHeader: header,
        seed: childForkSeed(source.events, boundary),
        ...(eventsBeforeV58 !== undefined && { eventsBeforeV58 }),
      },
    };
  }

  /**
   * 對話行程答前台的 `fork-seed`：本文是客戶端那一顆 `thread.fork` 封包。分得出去回 `{ fork }`（子 thread 的 seed），
   * 分不出去回 `{ answer }`（前台原樣回給客戶端）。
   */
  async function forkSeedRoute(sourceId: string, request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return new Response('bad request', { status: 400 });
    }
    const id = (body as { id?: unknown } | null)?.id;
    if (typeof id !== 'number') return new Response('bad request', { status: 400 });
    return json(await forkSourceOf(sourceId, id, body));
  }

  /**
   * 對話行程答前台的 `fork-adopt`：本文是 `{ id, fork }`，`fork` 是來源行程 `fork-seed` 回的那一份。照 single 分叉的第 5、6 步建這一條，
   * 回給客戶端的那一份（成功帶子 thread 的 id）。
   */
  async function forkAdoptRoute(childId: string, request: Request): Promise<Response> {
    let body: {
      id?: unknown;
      fork?: { sourceHeader?: unknown; seed?: unknown };
      accountId?: unknown;
    } | null;
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return new Response('bad request', { status: 400 });
    }
    const id = body?.id;
    const fork = body?.fork;
    if (
      typeof id !== 'number' ||
      typeof fork?.sourceHeader !== 'object' ||
      fork.sourceHeader === null ||
      !Array.isArray(fork.seed)
    ) {
      return new Response('bad request', { status: 400 });
    }
    const forkedBy =
      typeof body?.accountId === 'string' && body.accountId !== ''
        ? ({ kind: 'account', userId: body.accountId } as const)
        : undefined;
    const child = await threadOrError(
      childId,
      id,
      fork as ThreadForkSeed,
      'full',
      undefined,
      'command',
      forkedBy,
    );
    if (child instanceof Response) return child;
    return json(successResponse('thread.fork', id, { ok: true, value: { threadId: childId } }));
  }

  /**
   * `thread.delete`／`thread.restore`。**不經 `threadFor`**，同釘選與封存：刪的是落盤的軌跡，為了刪一條把它建起來是反的。
   */
  async function handleDeletion(
    threadId: string,
    id: number,
    method: 'thread.delete' | 'thread.restore',
    principal: WirePrincipal,
  ): Promise<Response> {
    const port = options.threadDeletion;
    if (port === undefined) {
      return json(
        errorResponse(
          id,
          'not_supported',
          '這台 server 沒有已刪除存放區（沒落盤：清單上 session-persistence 那一列沒掛上）',
        ),
      );
    }
    const actor = principal ?? OWNER_PRINCIPAL;
    try {
      if (method === 'thread.delete') {
        const title = await storedTitle(threadId);
        const view = await port.delete({
          threadId,
          actor,
          ...(title !== undefined && { title }),
        });
        feed.announce({ type: 'removed', threadId });
        return json(
          successResponse('thread.delete', id, {
            ok: true,
            value: { threadId, deletedAt: view.deletedAt, expiresAt: view.expiresAt },
          }),
        );
      }
      await port.restore({ threadId, actor });
      return json(successResponse('thread.restore', id, { ok: true, value: { threadId } }));
    } catch (error) {
      if (error instanceof ThreadDeletionError) {
        const failure = deletionFailure(method, id, error.code);
        if (failure !== undefined) return json(failure);
      }
      return json(
        errorResponse(
          id,
          'unknown_error',
          withheldReason(
            options.warn,
            method === 'thread.delete' ? '刪除沒做成' : '復原沒做成',
            `[已刪除存放區] "${threadId}" ${method} 沒做成`,
            error,
          ),
        ),
      );
    }
  }

  /** 列表上這條 thread 的標題，給刪除時記進已刪除清單用。讀不到就不記（清單照列，只是沒有標題）。 */
  async function storedTitle(threadId: string): Promise<string | undefined> {
    if (options.listThreads === undefined) return undefined;
    try {
      const stored = await options.listThreads(new AbortController().signal);
      return stored.items.find((item) => item.threadId === threadId)?.title;
    } catch {
      return undefined;
    }
  }

  /**
   * `GET /threads/deleted`：這個專案格已刪除的會話，含已過寬限期的（索引不清，`expiresAt` 已過的不能復原）。**不經 `threadFor`**，同 `handleList`。
   */
  async function handleDeletedList(principal: WirePrincipal): Promise<Response> {
    const port = options.threadDeletion;
    if (port === undefined) {
      return json(
        errorResponse(
          null,
          'not_supported',
          '這台 server 的已刪除存放區沒接（沒落盤：清單上 session-persistence 那一列沒掛上）',
        ),
      );
    }
    try {
      const rows = await port.deleted();
      const items = rows
        .filter((row) => principal.kind !== 'account' || deletedByAccount(row.deletedBy, principal))
        .map(({ threadId, title, deletedAt, expiresAt }) => ({
          threadId,
          ...(title !== undefined && { title }),
          deletedAt,
          expiresAt,
        }));
      return json({ type: 'success', id: null, result: { items } });
    } catch (error: unknown) {
      return json(
        errorResponse(
          null,
          'unknown_error',
          withheldReason(options.warn, '已刪除清單列不出來', '[已刪除存放區] 清單讀不動', error),
        ),
      );
    }
  }

  async function withoutDeleted<
    T extends { readonly items: readonly { readonly threadId: string }[] },
  >(found: T): Promise<T> {
    const hidden = await options.deletionGate?.hiddenIds?.();
    if (hidden === undefined || hidden.size === 0) return found;
    return { ...found, items: found.items.filter((item) => !hidden.has(item.threadId)) };
  }

  /**
   * `GET /threads`。**不經 `threadFor`**：一條 thread 都不為列表建（同 `run.cancel` 的理由，而且這裡更嚴——
   * 列的正是還沒開起來的那些）。讀不動整個目錄是協定層的錯，同 `threadOrError` 的分寸。
   *
   * 查詢參數（一次一頁、只比標題、封存、指定幾條）見 `@nexus/wire` 的 `thread-list-query.ts`；不帶就是整份。
   */
  async function handleList(
    params: URLSearchParams,
    signal: AbortSignal,
    principal: WirePrincipal,
  ): Promise<Response> {
    const parsed = parseThreadListQuery(params);
    if (!parsed.ok) return json(errorResponse(null, 'invalid_argument', parsed.message));
    if (options.listThreads === undefined) {
      return json(
        errorResponse(
          null,
          'not_supported',
          '這台 server 的會話日誌只在記憶體裡（沒接落盤：清單上 session-persistence 那一列沒掛上），以前的 thread 列不出來',
        ),
      );
    }
    let stored: StoredThreadList;
    try {
      stored = await withoutDeleted(await options.listThreads(signal));
    } catch (error: unknown) {
      return json(
        errorResponse(
          null,
          'unknown_error',
          withheldReason(
            options.warn,
            '以前的 thread 列不出來',
            '[列表] 以前的 thread 列不出來',
            error,
          ),
        ),
      );
    }
    const organization = options.threadOrganization;
    const mine = (threadId: string): boolean => visibleInList(principal, threadId, stored.access);
    const page = pageThreadList(
      stored.items.filter((item) => mine(item.threadId)),
      parsed.query,
      new Set(organization?.archivedThreadIds ?? []),
    );
    const pinnedIds = await visibleIds(
      principal,
      [...(organization?.pinnedThreadIds ?? [])],
      signal,
    );
    const archivedIds = await visibleIds(
      principal,
      [...(organization?.archivedThreadIds ?? [])],
      signal,
    );
    const response: ThreadListResponse = {
      type: 'success',
      result: {
        ...(page.nextCursor !== undefined && { nextCursor: page.nextCursor }),
        // 釘選與封存兩個集合跟著列表走：開頁面就拿得到，不必為了畫側欄先打五支 RPC。沒接整理檔的 server 不送。
        ...(organization !== undefined && {
          pinnedThreadIds: [...pinnedIds],
          archivedThreadIds: [...archivedIds],
        }),
        unreadable: stored.unreadable,
        items: page.items.map((item) => ({
          ...item,
          // 同全域下行的狀態：停在等人回答也算在跑，兩邊是同一個判準。
          running:
            ready.get(item.threadId)?.pump.agentRunning ??
            options.runningElsewhere?.(item.threadId) ??
            false,
        })),
      },
    };
    return json(response);
  }

  /**
   * `POST /threads/search`。**不經 `threadFor`**，同列表。先後見 `@nexus/wire` 的 `THREAD_SEARCH_PATH`。
   */
  async function handleSearch(
    body: unknown,
    signal: AbortSignal,
    principal: WirePrincipal,
  ): Promise<Response> {
    const query = (body as { query?: unknown } | null)?.query;
    let result: ThreadSearchResult;
    try {
      if (options.searchThreads === undefined) {
        normalizeThreadSearchQuery(query);
        return json(
          errorResponse(
            null,
            'not_supported',
            '這台 server 沒掛會話內容搜尋（清單上 thread-search 那一列沒掛上），只能比標題',
          ),
        );
      }
      result = await withoutDeleted(await options.searchThreads(query, signal));
      if (principal.kind === 'account') {
        const listed = await listedAccess(signal);
        result = {
          ...result,
          items: result.items.filter((item) => visibleInList(principal, item.threadId, listed)),
        };
      }
    } catch (error: unknown) {
      // 這兩種的訊息接了原始錯誤，可能帶主機路徑；其餘種類的訊息是自己組的固定字句，照舊上線。
      if (
        !(error instanceof ThreadSearchError) ||
        error.kind === 'index-failed' ||
        error.kind === 'persistence-failed'
      ) {
        return json(
          errorResponse(
            null,
            'unknown_error',
            withheldReason(options.warn, '搜尋失敗', '[搜尋] 搜尋失敗', error),
          ),
        );
      }
      return json(errorResponse(null, SEARCH_ERROR_CODES[error.kind], error.message));
    }
    const response: ThreadSearchResponse = { type: 'success', result };
    return json(response);
  }

  /**
   * `GET /threads/:id/history`。**經 `threadFor`**，跟列表相反：web 拿歷史之前已經開了下行、這條 thread 本來就建起來了。
   *
   * **讀的是記憶體裡那份 root 日誌，不讀檔**：它含上一個行程留下的 seed（`SessionLog` 建構時接上），也含這個
   * 行程寫的、還沒落盤的那幾筆——讀檔的話那幾筆的 frame 可能早就送出去了，兩邊都沒有。順帶的：沒接
   * 落盤的組裝上，同一個行程裡切回去也有歷史。
   */
  async function handleHistory(
    threadId: string,
    search: URLSearchParams,
    profile: ThreadProfile,
    principal: WirePrincipal,
  ): Promise<Response> {
    const query = historyQueryOf(search);
    if (query instanceof Response) return query;
    const thread = await threadOrError(threadId, null, undefined, profile, principal, 'history');
    if (thread instanceof Response) return thread;
    let result: ThreadHistoryResult;
    try {
      result = historyPage(
        thread.pump.sessionLog.events,
        query,
        thread.pump.awaitingInput ? { gatedTools: thread.pump.gatedTools } : undefined,
        // **不要在這裡讀 `result`**：這顆回呼跑在 `historyPage` 裡面，那時它還沒被賦值。
        (bytes) =>
          options.warn?.(
            `[歷史] thread ${threadId} 的一頁超過上限：${String(bytes)} bytes。` +
              `單獨一輪就超標，不從輪中間切（#479）。`,
          ),
        toolTextLimits,
        threadTitleLimits,
        thread.pump.projectionUnits,
        thread.pump.projectionChildren(),
        { projections: thread.pump.projectionValues, legacy: thread.pump.legacyLog() },
      );
    } catch (error: unknown) {
      if (error instanceof HistoryQueryError) {
        return json(errorResponse(null, 'invalid_argument', error.message));
      }
      throw error;
    }
    const response: ThreadHistoryResponse = { type: 'success', result };
    return json(response);
  }

  /**
   * `GET /threads/:id/subagents/:runId/history`：背景子代理
   * 自己那份對話的一頁歷史，契約見 `subagentHistoryPath`。**對它自己的日誌套同一個 `historyPage`**，所以人說的話、模型回覆、
   * 工具卡、分頁與位元組上限都跟主對話那條一樣。
   *
   * **不經 `threadFor`**：這條 thread 沒載入時（重啟之後）不為了讀歷史建一個 agent，讀落盤的那份（`readSubagentSession`，
   * 唯讀冷讀）；載入著的就讀記憶體裡的日誌（含還沒落盤的那幾筆）。**找不到一律 `subagent_not_found`**：編號長得不對、不是
   * 這條 thread 的、日誌不存在或讀不到，不細分。
   */
  async function handleSubagentHistory(
    threadId: string,
    runId: string,
    search: URLSearchParams,
  ): Promise<Response> {
    const query = historyQueryOf(search);
    if (query instanceof Response) return query;
    const notFound = () =>
      json(errorResponse(null, SUBAGENT_NOT_FOUND, `沒有編號 ${runId} 的背景子代理`));
    if (!isBackgroundRunId(runId)) return notFound();
    const existing = threads.get(threadId);
    const thread = existing === undefined ? undefined : await existing.catch(() => undefined);
    const live = thread?.pump.sessions.get({ kind: 'subagent', runId });
    let events: readonly SessionEvent[] | undefined = live?.events;
    if (events === undefined) {
      try {
        events = await options.readSubagentSession?.(threadId, runId);
      } catch (error: unknown) {
        // 讀不到（壞檔、版本太新）一樣是找不到，原因講給操作的人聽，不送給呼叫端。
        options.warn?.(
          `[歷史] thread ${threadId} 的子代理 ${runId} 讀不出來：${errorMessage(error)}`,
        );
      }
    }
    if (events === undefined) return notFound();
    let result: ThreadHistoryResult;
    try {
      result = historyPage(
        events,
        query,
        undefined,
        (bytes) =>
          options.warn?.(
            `[歷史] thread ${threadId} 的子代理 ${runId} 的一頁超過上限：${String(bytes)} bytes。` +
              `單獨一輪就超標，不從輪中間切（#479）。`,
          ),
        toolTextLimits,
        threadTitleLimits,
        SESSION_LEDGER_UNITS,
      );
    } catch (error: unknown) {
      if (error instanceof HistoryQueryError) {
        return json(errorResponse(null, 'invalid_argument', error.message));
      }
      throw error;
    }
    const response: ThreadHistoryResponse = { type: 'success', result };
    return json(response);
  }

  /** `GET /threads/:id/events?from=&limit=`：日誌上 `seq` 從 `from` 起的事件，原樣，不經投影單元。 */
  async function handleThreadEvents(
    threadId: string,
    search: URLSearchParams,
    principal: WirePrincipal,
  ): Promise<Response> {
    const from = wholeNumberOf(search.get('from'));
    const limitText = search.get('limit');
    const limit = limitText === null ? THREAD_EVENTS_PAGE_MAX : wholeNumberOf(limitText);
    if (from === undefined || limit === undefined || limit < 1) {
      return json(errorResponse(null, 'invalid_argument', 'from 要是非負整數，limit 要是正整數'));
    }
    const thread = await threadOrError(threadId, null, undefined, 'full', principal);
    if (thread instanceof Response) return thread;
    const result = threadEventsPage(thread.pump.sessionLog.events, from, limit);
    return json({ type: 'success', result } satisfies ThreadEventsResponse);
  }

  /**
   * `GET`／`HEAD /threads/:id/log`：權限見 `mayAccountDownloadLog`，主機擁有者全部。`HEAD` 只回能不能下載，不讀檔、不記稽核；
   * `GET` 先讀穩定快照、記好稽核（大小就是要送的位元組數），才送。
   */
  async function handleThreadLog(
    threadId: string,
    probe: boolean,
    principal: WirePrincipal,
  ): Promise<Response> {
    const port = options.threadLog;
    if (port === undefined) return new Response('not found', { status: 404 });
    if (!THREAD_LOG_ID.test(threadId)) {
      return new Response('malformed thread id', { status: 400 });
    }
    let access: Awaited<ReturnType<typeof accessOfThread>>;
    try {
      access = await accessOfThread(threadId);
    } catch (error: unknown) {
      options.warn?.(`[日誌下載] thread "${threadId}" 的擁有者讀不了：${errorChain(error)}`);
      return new Response('access failed', { status: 500 });
    }
    if (access === undefined) return new Response('not found', { status: 404 });
    const { owner } = access;
    const allowed =
      principal.kind === 'owner' ||
      (principal.kind === 'account' &&
        mayAccountDownloadLog(
          principal,
          owner,
          owner?.kind === 'account' ? port.accountRole(owner.userId) : undefined,
        ));
    if (!allowed) {
      return json(
        errorResponse(null, THREAD_NOT_OWNED, `沒有下載 thread "${threadId}" 會話日誌的權限`),
        403,
      );
    }
    if (probe) return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
    let file: Awaited<ReturnType<ThreadLogPort['read']>>;
    try {
      file = await port.read(threadId);
    } catch (error: unknown) {
      options.warn?.(`[日誌下載] thread "${threadId}" 的會話日誌讀不了：${errorChain(error)}`);
      return new Response('log read failed', { status: 500 });
    }
    if (file === undefined) return new Response('not found', { status: 404 });
    try {
      await port.recordDownload({
        event: 'log_download',
        threadId,
        bytes: file.bytes.length,
        ...(principal.kind === 'account'
          ? { by: principal.accountId, byLoginId: principal.loginId }
          : { byHostOwner: true as const }),
      });
    } catch (error: unknown) {
      options.warn?.(`[日誌下載] thread "${threadId}" 的下載稽核寫不進去：${errorChain(error)}`);
      return new Response('audit failed', { status: 500 });
    }
    return new Response(file.bytes, {
      headers: {
        'content-type': THREAD_LOG_MEDIA_TYPE,
        'content-disposition': `attachment; filename="${threadLogFileName(threadId, file.fileName)}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    });
  }

  /**
   * `GET /threads/:id/trajectory/turn?seq=|messageId=[&runId=]`：
   * 軌跡某個邏輯輪的細節，契約見 `trajectoryTurnPath`。**這裡只負責找到日誌與單元、把錨點交下去、把結果與失敗翻成封包**；
   * 折疊本身是軌跡投影單元的 `detail`（同一個 `apply`），所以 host 不依賴軌跡插件，沒掛它就是 `not_supported`。
   *
   * **經 `threadFor`，同 `handleHistory`**：要的是這條 thread 組裝裡的投影單元，web 看觀測分頁之前這條 thread 已經建起來了。
   * 日誌的來源跟歷史頁同一套：root 讀記憶體裡那份（含 seed 與還沒落盤的）；子代理先讀 live 的，沒有就冷讀落盤的。
   */
  async function handleTrajectoryTurn(
    threadId: string,
    search: URLSearchParams,
    principal: WirePrincipal,
  ): Promise<Response> {
    const runId = search.get('runId');
    const seq = search.get('seq');
    const messageId = search.get('messageId');
    if (runId === null && seq === null && messageId === null) {
      return json(
        errorResponse(null, 'invalid_argument', '要給 seq 或 messageId（背景子代理可只給 runId）'),
      );
    }
    const thread = await threadOrError(threadId, null, undefined, 'full', principal);
    if (thread instanceof Response) return thread;
    const unit = thread.pump.projectionUnits.find((each) => each.key === TRAJECTORY_PROJECTION);
    if (unit?.detail === undefined) {
      return json(errorResponse(null, 'not_supported', '這台 server 沒掛軌跡投影，沒有可拉的細節'));
    }
    let events: readonly SessionEvent[] | undefined;
    if (runId === null) {
      events = thread.pump.sessionLog.events;
    } else {
      if (!SUBAGENT_RUN_ID.test(runId)) {
        return json(errorResponse(null, SUBAGENT_NOT_FOUND, `沒有編號 ${runId} 的子代理`));
      }
      events = thread.pump.sessions.get({ kind: 'subagent', runId })?.events;
      if (events === undefined) {
        try {
          events = await options.readSubagentSession?.(threadId, runId);
        } catch (error: unknown) {
          options.warn?.(
            `[軌跡] thread ${threadId} 的子代理 ${runId} 讀不出來：${errorMessage(error)}`,
          );
        }
      }
      if (events === undefined) {
        return json(errorResponse(null, SUBAGENT_NOT_FOUND, `沒有編號 ${runId} 的子代理`));
      }
    }
    try {
      const result = unit.detail(events, {
        ...(seq === null ? {} : { seq }),
        ...(messageId === null ? {} : { messageId }),
      });
      // 單元的 `detail` 回 `unknown`（host 不知道各單元的形狀）；軌跡這一個的形狀由 `@nexus/wire` 的 `TrajectoryTurnDetail` 定。
      return json({
        type: 'success',
        result: result as TrajectoryTurnDetail,
      } satisfies TrajectoryTurnResponse);
    } catch (error: unknown) {
      if (error instanceof ProjectionDetailError) {
        return json(
          errorResponse(
            null,
            error.kind === 'not-found' ? TURN_NOT_FOUND : 'invalid_argument',
            error.message,
          ),
        );
      }
      return json(
        errorResponse(
          null,
          'unknown_error',
          withheldReason(
            options.warn,
            '軌跡折不出來',
            `[軌跡] thread ${threadId} 折不出細節`,
            error,
          ),
        ),
      );
    }
  }

  type ReferenceListResult = Extract<
    FileReferenceListResponse | SessionReferenceListResponse,
    { readonly type: 'success' }
  >['result'];

  async function referenceResponse(
    list: (() => Promise<ReferenceListResult>) | undefined,
    signal: AbortSignal,
    what: string,
    logPrefix: string,
  ): Promise<Response> {
    let result: ReferenceListResult;
    try {
      result = list === undefined ? { available: false } : await list();
    } catch (error: unknown) {
      signal.throwIfAborted();
      return changesResponse(
        errorResponse(null, 'unknown_error', withheldReason(options.warn, what, logPrefix, error)),
      );
    }
    return changesResponse({ type: 'success', result });
  }

  /**
   * `GET /threads/:id/file-references?query=`：`@` 後面那一段的候選。
   * 契約見 `@nexus/wire` 的 `file-references.ts`，查法與圍堵見 `file-references.ts`。
   *
   * **經 `threadFor`，同 `slash.list`**：打 `@` 多半發生在第一句之前，所以沒開過的 thread 要為它建起來，而不是像
   * `changes` 那樣回 404。也同 `slash.list` **不看「還在跑」與核准點**：它只讀，沒有東西可以跟誰賽跑。
   *
   * **取消與失敗分開**：請求被取消（web 每打一個字就取消上一次）時照樣拋出去，由載體收掉，同 `changes/diff`；
   * 其他失敗（例如工作區根讀不到，索引不落定成空的）回協定層的錯誤封包。
   */
  async function handleFileReferences(
    threadId: string,
    search: URLSearchParams,
    signal: AbortSignal,
    principal: WirePrincipal,
  ): Promise<Response> {
    const thread = await threadOrError(threadId, null, undefined, 'full', principal);
    if (thread instanceof Response) return thread;
    const { fileSearch } = thread;
    return referenceResponse(
      fileSearch &&
        (async () => {
          const query = search.get('query') ?? '';
          const candidates = await listFileReferences(fileSearch, query, signal);
          return { available: true, candidates };
        }),
      signal,
      '列不出檔案',
      `[檔案] thread ${threadId} 列不出檔案`,
    );
  }

  /**
   * `GET /threads/:id/session-references?query=`：`@` 後面那一段的會話候選。
   * 契約見 `@nexus/wire` 的 `session-references.ts`，查法見 `session-reference-candidates.ts`。
   *
   * **不經 `threadOrError`**：候選是冷讀，為了回一份清單把 thread 建起來是反的（同 `handleList`）。取消與失敗分開，同 `handleFileReferences`。
   */
  async function handleSessionReferences(
    threadId: string,
    search: URLSearchParams,
    signal: AbortSignal,
    principal: WirePrincipal,
  ): Promise<Response> {
    const list = options.listSessionReferences?.bind(options);
    const visible = referenceVisibleTo(
      principal.kind === 'account' ? ownerToRecord(principal) : undefined,
    );
    return referenceResponse(
      list &&
        (async () => {
          const candidates = await list(threadId, search.get('query') ?? '', signal, visible);
          return { available: true, candidates };
        }),
      signal,
      '列不出會話',
      `[會話] thread ${threadId} 列不出會話`,
    );
  }

  /**
   * `GET /threads/:id/changes/summary?seq=`：400 座標不對，404 這台 server 不再服務這份摘要。
   *
   * **錯誤協定是這個檔案的第三種寫法，刻意的**：檔頭那兩層（載體層 status、協定層 200＋封包）是我們自己的 RPC
   * 形狀，這兩條是裸 status。「這台 server 根本不記改動（沒給 `--workspace`）」與「這份摘要已經不在」
   * 也刻意壓成同一個 404——跟 `handleList` 分得出「沒開」與「空的」不同，對 web 這兩種是同一個動作：不畫卡。
   *
   * **不經 `threadFor`**：摘要只對這個行程裡活著的 thread 存在，為了回一句「沒有」把一條 thread 建起來是反的
   * （同 `handleList` 的分寸）。
   */
  function handleChangesSummary(threadId: string, search: URLSearchParams): Response {
    const seq = coordinate(search.get('seq'));
    if (seq === undefined) return changesResponse('Invalid change summary coordinates.', 400);
    const state = ready.get(threadId);
    const summary = state?.workspaceChanges?.serviceFor(state.pump.sessionLog).summary(seq);
    if (summary === undefined) return changesResponse('Change summary unavailable.', 404);
    return changesResponse(summary);
  }

  /**
   * `GET /threads/:id/changes/diff?seq=&index=`：400 座標不對，404 這台 server 不再
   * 服務這份摘要、或沒有那個 index，500 讀檔失敗（找不到檔算 404）。請求被取消時照樣拋出去，由載體收掉。
   */
  async function handleChangesDiff(
    threadId: string,
    search: URLSearchParams,
    signal: AbortSignal,
  ): Promise<Response> {
    const seq = coordinate(search.get('seq'));
    const index = coordinate(search.get('index'));
    if (seq === undefined || index === undefined) {
      return changesResponse('Invalid changed file coordinates.', 400);
    }
    const state = ready.get(threadId);
    const service = state?.workspaceChanges?.serviceFor(state.pump.sessionLog);
    try {
      const diff = await service?.diff(seq, index, signal);
      if (diff === undefined) return changesResponse('Change comparison unavailable.', 404);
      return changesResponse(diff);
    } catch (error: unknown) {
      signal.throwIfAborted();
      const code = (error as { code?: unknown } | null)?.code;
      return changesResponse(
        'Change comparison unavailable.',
        code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 500,
      );
    }
  }

  /**
   * 座標 → 一個通過所有閘門的檔。**挑錨的是這裡**，見
   * `deliverable-files.ts` 的檔頭。命令通道從 `params` 讀座標。
   *
   * **`ready` 拿不到就拒，理由是手上根本沒有那份 events**：`state.pump.sessionLog` 才是這條
   * thread 的日誌，沒有 state 就沒有日誌可查，連那個 `seq` 上有沒有交付都答不出來。
   *
   * ## 續接線以下那些
   *
   * 一條續接回來的 thread，日誌裡混著兩群事件：**線以下**的（上一個行程寫的）與**以上**的
   * （這個行程寫的）。分界是逐事件的 `seq < storedCount`——`storedCount` 就是接回來那批的長度，
   * `SessionLog` 的 `#adoptSeed` 釘死 `event.seq === index`，所以這個比較是精確的，不是估計。
   *
   * 線以下那些逐事件問 {@link ThreadState.resumedWorkspaceRoot} 在不在：**那份日誌的 header 記著根的時候，
   * 線以下那些錨得住**；沒記的話，上一個行程當時的工作區根無從得知，拒。
   *
   * ### 為什麼「header 記著根」蘊含「線以下每一顆交付都錨在它」
   *
   * 這一步是承重句，**兩個別處的事實撐著它**，兩個都配了上游斷言：
   *
   * 1. **沒有工作區的那一段生不出交付。** `present` 在 `registry.capabilities` 沒有工作區能力、
   *    或 backend 缺席時直接拒（`harness/packages/nexus-plugin-present/src/index.ts` 的
   *    `PRESENT_NO_WORKSPACE_MESSAGE`；「有沒有工作區」讀 fs 把手的 `hasWorkspace()`，逐條 thread），所以一個沒給 `--workspace` 的行程續寫進這份日誌的那一段，
   *    裡面一顆 `deliverables/presented` 都不會有。**這是放寬的正確性前提**：哪天 `present` 改成
   *    「沒有工作區就錨在 cwd」，這條路就變成一次靜默錯檔。
   * 2. **有可寫根的那些段落，根一定等於 header 記的那個。** CLI 的 `assertSameWorkspaceRoot`
   *    （`resume-guards.ts` 的四格表）與 serve 的 `createThreadPlacer`（可寫根就是 header 記的那個，不是則拋）
   *    在每一次續接當場比過，不等就拋。
   *
   * 兩條合起來：header 記著根 ⟹ 這份日誌裡每一顆 `deliverables/presented` 都是在那個根底下宣告的。
   * 而 header 那一格只在會話出生時寫得進去——續接只覆寫 `version`、**不回填**那一格，格式 13 以前
   * 的行程又讀不動 13 的 header（`parseHeader` 的版本閘），所以沒有第三條路徑把它種進去。
   *
   * ### 兩道判準，都 fail-closed
   *
   * - **是那一格在不在，不是 `version >= 13`。** 一份 12 的日誌被 13 接回來之後 header 的
   *   `version` 會被覆寫成 13 而那一格仍然不在——照版本號判就會做出一次靜默錯檔，剛好是 header 那一格
   *   存在的理由。
   * - **記的根跟這一次的根不等也拒。** 上面第 2 條保證了走到這裡時兩者相等，所以這一道
   *   **永遠不會響**——它是那個保證的觀察點：守衛哪天鬆掉或轉交途中被換掉，這裡當場 404，
   *   而不是靜靜讀到另一個工作區裡的同名檔。
   */
  async function locateAt(
    threadId: string,
    seq: number,
    index: number,
  ): Promise<DeliverableResult<LocatedDeliverable>> {
    const state = ready.get(threadId);
    if (state === undefined) {
      return {
        kind: 'refused',
        reason: 'no-anchor',
        message: `讀不到：thread "${threadId}" 這台 server 沒有在服務。`,
      };
    }
    // **兩個拒絕分開講。** 壓成同一句的話，`workspaceRoot` 從組裝點一路傳到這裡的那條線就
    // **沒有任何觀察點**——拔掉 `cli.ts` 的回傳或 `serve-run.ts` 的轉交，全樹測試照樣綠，而真的
    // serve 上每一顆交付都 404。量過：兩條都拔，1169 條一條都不紅。
    const root = state.workspaceRoot;
    if (root === undefined) {
      return {
        kind: 'refused',
        reason: 'no-anchor',
        message: `讀不到：這台 server 這一次沒給 --workspace，交付檔沒有錨。`,
      };
    }
    if (seq < state.storedCount) {
      // 線以下：那份日誌的 header 記著根，才准用這一次的根當錨。兩道判準見檔頭。
      const recorded = state.resumedWorkspaceRoot;
      if (recorded === undefined) {
        return {
          kind: 'refused',
          reason: 'no-anchor',
          message:
            `讀不到：seq ${seq} 那顆交付是上一個行程寫的，而那份日誌的 header 沒記工作區根` +
            `——格式 13 以前的日誌都沒有這一格，所以它當時的根無從得知。` +
            `不能拿這一次的 --workspace 去讀它宣告的路徑（#504）。`,
        };
      }
      if (recorded !== root) {
        return {
          kind: 'refused',
          reason: 'no-anchor',
          message: `讀不到：seq ${seq} 那顆交付錨在工作區 ${recorded}，這台 server 這一次跑在 ${root}。`,
        };
      }
    }
    const declared = locateDeliverable(state.pump.sessionLog.events, seq, index);
    if (declared.kind === 'refused') return declared;
    return locateDeliverableFile(root, declared.value);
  }

  /**
   * 命令通道上的交付檔讀取：`deliverable.read` 與
   * `deliverable.readBytes`，契約與理由見 `@nexus/wire` 的 `DELIVERABLE_READ_METHOD`。
   *
   * **不經 `threadFor`**，同 `run.cancel` 與回饋：讀的是這條 thread 已經宣告過的檔，沒開過的 thread 沒有東西可讀，
   * 不為了回一個 `no-anchor` 建一個 agent。挑錨、找檔、上限全部走 {@link locateAt} 與 `deliverable-files.ts`，
   * 跟三條舊網址是同一份判定。
   */
  async function handleDeliverableCommand(
    threadId: string,
    method: DeliverableMethod,
    id: number,
    body: unknown,
  ): Promise<Response> {
    const params = (body as { params?: unknown }).params;
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
      return json(errorResponse(id, 'invalid_argument', `${method} 缺 params`));
    }
    const fields = params as Record<string, unknown>;
    const count = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const seq = count(fields.seq);
    const index = count(fields.index);
    if (seq === undefined || index === undefined) {
      return json(errorResponse(id, 'invalid_argument', '交付檔的座標不對。'));
    }
    // 沒給的欄位取預設；**給了卻不是非負整數**是參數不合格，不悄悄當沒給。
    const optional = (name: string, fallback: number): number | undefined =>
      fields[name] === undefined ? fallback : count(fields[name]);

    if (method === DELIVERABLE_READ_METHOD) {
      const offset = optional('offset', 0);
      // 沒給 `limit` 就是那一列講的上限，理由見 `deliverableLimits` 的說明：預設與上限是同一個數字。
      const limit = optional('limit', deliverableLimits.maxLines);
      if (offset === undefined || limit === undefined) {
        return json(errorResponse(id, 'invalid_argument', '交付檔的翻頁參數不對。'));
      }
      const found = await locateAt(threadId, seq, index);
      if (found.kind === 'refused') return deliverableFailure(DELIVERABLE_READ_METHOD, id, found);
      const page = await readDeliverablePage(found.value, deliverableLimits, offset, limit);
      if (page.kind === 'refused') return deliverableFailure(DELIVERABLE_READ_METHOD, id, page);
      return json(successResponse('deliverable.read', id, { ok: true, value: page.value }));
    }

    // `deliverable.readBytes`：**給 `offset`／`length` 就是窗口，都不給是整檔**（下載）。
    const windowed = fields.offset !== undefined || fields.length !== undefined;
    let value: DeliverableBytes;
    if (windowed) {
      const offset = optional('offset', 0);
      const length = optional('length', deliverableLimits.maxBytes);
      if (offset === undefined || length === undefined) {
        return json(errorResponse(id, 'invalid_argument', '交付檔的位元組窗口參數不對。'));
      }
      const window = resolveDeliverableWindow(offset, length, deliverableLimits);
      if (window.kind === 'refused')
        return deliverableFailure(DELIVERABLE_READ_BYTES_METHOD, id, window);
      const found = await locateAt(threadId, seq, index);
      if (found.kind === 'refused')
        return deliverableFailure(DELIVERABLE_READ_BYTES_METHOD, id, found);
      const read = await readDeliverableWindow(found.value, window.value);
      if (read.kind === 'refused')
        return deliverableFailure(DELIVERABLE_READ_BYTES_METHOD, id, read);
      value = read.value;
    } else {
      const found = await locateAt(threadId, seq, index);
      if (found.kind === 'refused')
        return deliverableFailure(DELIVERABLE_READ_BYTES_METHOD, id, found);
      const bytes = await readDeliverableBytes(found.value, deliverableLimits);
      if (bytes.kind === 'refused')
        return deliverableFailure(DELIVERABLE_READ_BYTES_METHOD, id, bytes);
      value = { ...found.value.stat, offset: 0, data: bytes.value, eof: true };
    }
    return encodeBinaryResult(id, value);
  }

  function firstHumanText(input: unknown): string | undefined {
    const messages = (input as { messages?: unknown })?.messages;
    if (!Array.isArray(messages)) {
      return undefined;
    }
    const first = messages.find(
      (message): message is { content: string } =>
        typeof message === 'object' &&
        message !== null &&
        typeof (message as { content?: unknown }).content === 'string',
    );
    return first?.content;
  }

  /**
   * 這個請求若指名一條 thread，就同步 +1 它的在途請求數，回「放掉」；不指名（列表、搜尋、全域下行）回 `undefined`。
   * 放掉時同時把最後活動時間推到現在（請求結束也算活動）。
   *
   * `thread.delete` 不算：它在請求裡等這條 thread 閒置（`releaseThreadWriter`），算進去就是在等自己，逾時
   * （{@link WireHandlerOptions.releaseIdleWaitMs}）拋錯、刪不成。
   */
  function holdThread(request: Request): (() => void) | undefined {
    const route = pathRoute(request);
    if (route === undefined) return undefined;
    if (route.kind === 'command' && route.method === 'thread.delete') return undefined;
    const id = route.threadId;
    httpInFlight.set(id, (httpInFlight.get(id) ?? 0) + 1);
    touchThread(id);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (httpInFlight.get(id) ?? 1) - 1;
      if (left <= 0) httpInFlight.delete(id);
      else httpInFlight.set(id, left);
      touchThread(id);
    };
  }

  /** 認證與信任檢查過之後的分派；`handle()` 在外面包一層請求計數。 */
  async function dispatchRequest(
    request: Request,
    pathname: string,
    profile: ThreadProfile,
    principal: WirePrincipal,
  ): Promise<Response> {
    const { searchParams } = new URL(request.url);
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    const wrongMediaType = () =>
      new Response('content type must be application/json', { status: 415 });
    if (profile === 'embed') {
      const refused = await embedRequestRefusal(pathname, principal);
      if (refused !== undefined) return refused;
    }
    const route = parsePath(pathname);
    if (route?.kind === 'log') {
      // 在帳號的「打不打得開」之前分流：下載看的是開它的人是誰（`mayAccountDownloadLog`），買方管理員打不開、卻下載得到一般使用者的。
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('not found', { status: 404 });
      }
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleThreadLog(route.threadId, request.method === 'HEAD', principal);
    }
    const notYours = await accountRequestRefusal(pathname, principal);
    if (notYours !== undefined) return notYours;
    if (pathname === THREADS_PATH) {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      // `GET` 沒有 body，這個 header 在這裡純粹是閘門：見 `THREADS_PATH` 的說明。
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleList(searchParams, request.signal, principal);
    }
    if (pathname === DELETED_THREADS_PATH) {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleDeletedList(principal);
    }
    if (pathname === THREAD_SEARCH_PATH) {
      if (request.method !== 'POST') return new Response('not found', { status: 404 });
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return new Response('body is not JSON', { status: 400 });
      }
      return handleSearch(body, request.signal, principal);
    }
    if (pathname === THREAD_FEED_PATH) {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      // 同列表那一條：`GET` 沒有 body，這個 header 純粹是閘門。
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return openFeed(request.signal, principal);
    }
    if (route?.kind === 'upload') {
      // 上傳：位元組不是 JSON，所以不走下面那道 `application/json` 閘門，換成
      // `application/octet-stream`（同樣不是 simple request，見 `@nexus/wire` 的 `attachments.ts`）。
      if (request.method !== 'POST') return new Response('not found', { status: 404 });
      if (mediaType !== 'application/octet-stream') {
        return new Response('content type must be application/octet-stream', { status: 415 });
      }
      return handleUpload(route.threadId, searchParams, request, principal);
    }
    if (route?.kind === 'attachment') {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleAttachment(route.threadId, route.attachmentId);
    }
    if (route?.kind === 'history') {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      // 同列表那一條：`GET` 沒有 body，這個 header 純粹是閘門。
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleHistory(route.threadId, searchParams, profile, principal);
    }
    if (route?.kind === 'subagent-history') {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleSubagentHistory(route.threadId, route.runId, searchParams);
    }
    if (route?.kind === 'trajectory-turn') {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleTrajectoryTurn(route.threadId, searchParams, principal);
    }
    if (route?.kind === 'events') {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleThreadEvents(route.threadId, searchParams, principal);
    }
    if (route?.kind === 'file-references') {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      // 同列表那一條：`GET` 沒有 body，這個 header 純粹是閘門。
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleFileReferences(route.threadId, searchParams, request.signal, principal);
    }
    if (route?.kind === 'session-references') {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return handleSessionReferences(route.threadId, searchParams, request.signal, principal);
    }
    if (route?.kind === 'changes-summary' || route?.kind === 'changes-diff') {
      if (request.method !== 'GET') return new Response('not found', { status: 404 });
      // 同列表那一條：`GET` 沒有 body，這個 header 純粹是閘門。
      if (mediaType !== JSON_MEDIA_TYPE) return wrongMediaType();
      return route.kind === 'changes-summary'
        ? handleChangesSummary(route.threadId, searchParams)
        : handleChangesDiff(route.threadId, searchParams, request.signal);
    }
    if (request.method !== 'POST' || route === undefined) {
      return new Response('not found', { status: 404 });
    }
    if (mediaType !== JSON_MEDIA_TYPE) {
      return wrongMediaType();
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return new Response('body is not JSON', { status: 400 });
    }
    return route.kind === 'stream'
      ? handleStream(route.threadId, body, request.signal, profile, principal, request.headers)
      : handleCommand(route.threadId, route.method, body, request.signal, profile, principal);
  }

  async function accessOfThread(
    threadId: string,
  ): Promise<{ readonly profile: ThreadProfile; readonly owner?: ThreadOwner } | undefined> {
    const loaded = threads.get(threadId);
    if (loaded !== undefined) {
      const state = await loaded.catch(() => undefined);
      if (state !== undefined) return state;
    }
    return (await options.storedAccess?.(threadId)) ?? options.threadAccessElsewhere?.(threadId);
  }

  async function accessRoute(threadId: string): Promise<Response> {
    try {
      const access = await accessOfThread(threadId);
      return json({
        access:
          access === undefined
            ? null
            : {
                profile: access.profile,
                ...(access.owner !== undefined && { owner: access.owner }),
              },
      });
    } catch (error: unknown) {
      options.warn?.(`thread "${threadId}" 的擁有者讀不了：${errorChain(error)}`);
      return new Response('access failed', { status: 500 });
    }
  }

  /** 這條已刪除的 thread 是誰刪的；不在已刪除存放區回 `undefined`。 */
  async function deletedByOf(threadId: string): Promise<WirePrincipal | undefined> {
    const rows = await options.threadDeletion?.deleted();
    return rows?.find((row) => row.threadId === threadId)?.deletedBy;
  }

  function deletedByAccount(by: WirePrincipal | undefined, principal: AccountPrincipal): boolean {
    return by?.kind === 'account' && by.accountId === principal.accountId;
  }

  /**
   * 帳號在進任何指名 thread 的路由之前：那條 thread 要是這個帳號的（`mayAccountOpenThread`）。
   * 磁碟上與記憶體裡都沒有的是新的，放行（建好之後 `threadOrError` 再核一次，同一個新 id 的並行請求只有先到的算開的人）；
   * 已刪除的只有刪它的那個帳號碰得到（復原）。讀不了 header 回跟獨立頁面打開它時一樣的碼。
   * per-thread 的前台轉送前先過這一道（還沒 `ensure`，不為一條會被拒的 thread 起行程），對話行程收到之後照樣再核一次。
   *
   * @returns 要回的拒絕；`undefined` 是放行（也包括不是帳號、不指名 thread 的路徑）。
   */
  async function accountRequestRefusal(
    pathname: string,
    principal: WirePrincipal,
  ): Promise<Response | undefined> {
    if (principal.kind !== 'account') return undefined;
    const route = parsePath(pathname);
    if (route === undefined) return undefined;
    let access: Awaited<ReturnType<typeof accessOfThread>>;
    try {
      access = await accessOfThread(route.threadId);
    } catch (error: unknown) {
      return threadFailure(route.threadId, null, error);
    }
    if (access !== undefined) {
      return mayAccountOpenThread(principal, access)
        ? undefined
        : accountNotOwned(null, route.threadId);
    }
    if ((await options.deletionGate?.hiddenReason(route.threadId)) === undefined) return undefined;
    return deletedByAccount(await deletedByOf(route.threadId), principal)
      ? undefined
      : accountNotOwned(null, route.threadId);
  }

  /** 列表上每一條的設定檔與擁有者；沒接列表、讀不動回 `undefined`（帳號就看不到沒載進記憶體的）。 */
  async function listedAccess(
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, StoredThreadAccess> | undefined> {
    try {
      return (await options.listThreads?.(signal))?.access;
    } catch {
      return undefined;
    }
  }

  /** 這個身分看不看得到列表上的這一條：帳號只看得到自己的，其餘照舊全看。 */
  function visibleInList(
    principal: WirePrincipal,
    threadId: string,
    listed: ReadonlyMap<string, StoredThreadAccess> | undefined,
  ): boolean {
    if (principal.kind !== 'account') return true;
    const access = ready.get(threadId) ?? listed?.get(threadId);
    return access !== undefined && mayAccountOpenThread(principal, access);
  }

  /** 把一組 id 過成這個身分看得到的。 */
  async function visibleIds(
    principal: WirePrincipal,
    ids: readonly string[],
    signal: AbortSignal,
  ): Promise<readonly string[]> {
    if (principal.kind !== 'account') return ids;
    const listed = await listedAccess(signal);
    const mine = new Set<string>();
    for (const threadId of ids) {
      if (visibleInList(principal, threadId, listed)) {
        mine.add(threadId);
        continue;
      }
      if (listed?.has(threadId) === true) continue;
      try {
        const access = await accessOfThread(threadId);
        if (access !== undefined && mayAccountOpenThread(principal, access)) mine.add(threadId);
      } catch {
        continue;
      }
    }
    return ids.filter((threadId) => mine.has(threadId));
  }

  /**
   * 嵌入連線在進任何路由之前：路由要在白名單上，碰的 thread 要是嵌入版開的、而且這個身分打得開。
   * 記憶體裡的看它的設定檔與擁有者；不在記憶體裡的冷讀 header（不建 agent），磁碟上也沒有就是新的、照嵌入版開、歸這個身分（主機擁有者開的不記）；
   * header 讀不了就拒，碼跟獨立頁面打開它時一樣（{@link threadFailure}）。建好之後 `threadOrError` 再核一次（並行建同一個新 id）。
   *
   * @returns 要回的回應；`undefined` 是放行。
   */
  async function embedRequestRefusal(
    pathname: string,
    principal: WirePrincipal,
  ): Promise<Response | undefined> {
    const route = parsePath(pathname);
    if (route === undefined || !isEmbedAccessRoute(route.kind)) {
      return new Response('not found', { status: 404 });
    }
    const loaded = threads.get(route.threadId);
    let access: { readonly profile: ThreadProfile; readonly owner?: ThreadOwner } | undefined;
    if (loaded !== undefined) {
      access = await loaded.catch(() => undefined);
    } else {
      try {
        access = await options.storedAccess?.(route.threadId);
      } catch (error: unknown) {
        return threadFailure(route.threadId, null, error);
      }
    }
    if (access === undefined) return undefined;
    if (access.profile !== 'embed') {
      return refuseEmbed('not_embedded', null, route.threadId, principal, route.kind);
    }
    return mayOpenEmbedThread(principal, access.owner)
      ? undefined
      : refuseEmbed('thread_not_owned', null, route.threadId, principal, route.kind);
  }

  async function commandRefusal(
    threadId: string,
    id: number | null,
    principal: WirePrincipal,
    embedded: boolean,
  ): Promise<Response | undefined> {
    if (!embedded && principal.kind !== 'account') return undefined;
    let access: Awaited<ReturnType<typeof accessOfThread>>;
    try {
      access = await accessOfThread(threadId);
    } catch (error: unknown) {
      return threadFailure(threadId, id, error);
    }
    if (access === undefined) return undefined;
    if (embedded) {
      if (access.profile !== 'embed') {
        return refuseEmbed('not_embedded', id, threadId, principal, 'command');
      }
      return mayOpenEmbedThread(principal, access.owner)
        ? undefined
        : refuseEmbed('thread_not_owned', id, threadId, principal, 'command');
    }
    return principal.kind === 'account' && !mayAccountOpenThread(principal, access)
      ? accountNotOwned(id, threadId)
      : undefined;
  }

  /**
   * 嵌入連線碰到不是自己的、或不是嵌入版開的 thread：回拒絕，嵌入身分的再記一筆 `access`。
   * 主機擁有者從嵌入路由打的不記。稽核寫不進去不擋這個拒絕，講進 {@link WireHandlerOptions.warn}。
   */
  async function refuseEmbed(
    reason: AccessRecord['reason'],
    id: number | null,
    threadId: string,
    principal: WirePrincipal | undefined,
    route: EmbedAccessRoute,
  ): Promise<Response> {
    if (principal?.kind === 'embed' && options.embedStreams !== undefined) {
      try {
        const audit = options.embedStreams.audit();
        if (audit === undefined) throw new Error('稽核紀錄還沒打開');
        await audit.recordAccess({
          outcome: 'refused',
          ...auditIdentity(principal),
          threadId,
          route,
          reason,
        });
      } catch (error: unknown) {
        options.warn?.(
          `[嵌入下行] thread ${threadId} 拒絕 ${route} 的稽核紀錄寫不進去：${String(error)}`,
        );
      }
    }
    const refused = reason === 'not_embedded' ? notEmbedded(id, threadId) : notOwned(id, threadId);
    if (options.reportEmbedRefusals === true && principal?.kind === 'embed') {
      refused.headers.set(EMBED_REFUSED_HEADER, reason);
    }
    return refused;
  }

  /** 解開這個請求的路徑（先拿掉嵌入前綴，見 `parsePath`）；不是 thread 路徑或解不開回 `undefined`。 */
  function pathRoute(request: Request): ReturnType<typeof parsePath> {
    try {
      const { pathname } = new URL(request.url);
      return parsePath(withoutEmbedPrefix(pathname) ?? pathname);
    } catch {
      // 壞的百分號編碼：之後會被當 404，沒有 thread 可握。
      return undefined;
    }
  }

  function pathThreadId(request: Request): string | undefined {
    return pathRoute(request)?.threadId;
  }

  /** 見 {@link WireHandlerOptions.boundThread}：路徑指名的不是綁著的那一條就回拒絕。 */
  function notBound(request: Request): Response | undefined {
    if (options.boundThread === undefined) return undefined;
    const threadId = pathThreadId(request);
    if (threadId === undefined) return undefined;
    const bound = options.boundThread();
    return bound === threadId
      ? undefined
      : json(
          errorResponse(null, THREAD_NOT_BOUND, new ThreadNotBoundError(threadId, bound).message),
        );
  }

  /**
   * 對話行程的內部路由（{@link internalThreadPath}）：只在綁了 thread 的行程上、只給主機擁有者（前台不帶身分標頭），
   * 其餘回 `undefined` 照一般路由走。
   */
  function internalRoute(
    request: Request,
    pathname: string,
    principal: WirePrincipal,
  ): Response | Promise<Response> | undefined {
    if (options.boundThread === undefined || principal.kind !== 'owner') return undefined;
    const match =
      /^\/internal\/threads\/([^/]+)\/(activity|access|stop|plugins|turn-failures|plugin-failures|fork-seed|fork-adopt|flush|release|label-correct|label-backfill)$/u.exec(
        pathname,
      );
    if (match === null) return undefined;
    const threadId = decodeURIComponent(match[1]!);
    if (threadId !== options.boundThread()) return new Response('not bound', { status: 404 });
    if (match[2] === 'activity' && request.method === 'GET') {
      return json({ activity: activityOf(threadId) });
    }
    if (match[2] === 'access' && request.method === 'GET') return accessRoute(threadId);
    if (match[2] === 'plugins' && request.method === 'GET') {
      return json({ bindings: options.liveBindings?.(threadId) ?? [] });
    }
    if (match[2] === 'turn-failures' && request.method === 'GET') {
      return options.turnFailures?.() ?? new Response('not found', { status: 404 });
    }
    if (match[2] === 'plugin-failures') {
      const link = options.pluginFailures;
      if (link === undefined) return new Response('not found', { status: 404 });
      if (request.method === 'GET') return link.stream();
      if (request.method === 'POST') {
        return request.json().then(
          (body: unknown) =>
            link.ackBody(body)
              ? new Response(null, { status: 204 })
              : new Response('bad ack', { status: 400 }),
          () => new Response('bad ack', { status: 400 }),
        );
      }
      return new Response('method not allowed', { status: 405 });
    }
    if (match[2] === 'stop' && request.method === 'POST') {
      stopActivityOf(threadId);
      return new Response(null, { status: 204 });
    }
    if (match[2] === 'fork-seed' && request.method === 'POST')
      return forkSeedRoute(threadId, request);
    if (match[2] === 'fork-adopt' && request.method === 'POST') {
      return forkAdoptRoute(threadId, request);
    }
    if (match[2] === 'flush' && request.method === 'POST') return flushRoute(threadId);
    if (match[2] === 'release' && request.method === 'POST') return releaseRoute(threadId);
    if (match[2] === 'label-correct' && request.method === 'POST') {
      return request.json().then(
        async (body: unknown) => {
          const input = parseCorrectionInput(body);
          if (input === undefined) return new Response('bad request', { status: 400 });
          return json(await turnLabelWriter.correct(threadId, input));
        },
        () => new Response('bad request', { status: 400 }),
      );
    }
    if (match[2] === 'label-backfill' && request.method === 'POST') {
      return request.json().then(
        (body: unknown) => {
          const order = parseBackfillOrder(body);
          if (order === undefined) return new Response('bad request', { status: 400 });
          // 前台不等了（連線斷了）就中止：手上那一題中止、剩下的不送。
          return backfillResponse((onTurn) =>
            turnLabelWriter.backfill(threadId, order, onTurn, request.signal),
          );
        },
        () => new Response('bad request', { status: 400 }),
      );
    }
    return new Response('method not allowed', { status: 405 });
  }

  /**
   * 人工更正與補貼的寫者這一側（`turn-labels/turn-label-writer.ts`）：載入那條 thread。不存在、已刪除、子代理的會話當找不到；
   * 在但建不起來的，會變的（{@link mayOpenLater}）是 `unavailable`，補貼過一會再試；其餘是 `cannot_open`，再試也一樣。用的期間算一個在飛的請求，閒置逐出不撤它。**權限不在這裡判**：前台驗過才交過來，single 模式是同一個行程裡的直接呼叫，per-thread 是只給主機擁有者的內部路由。
   */
  const turnLabelWriter: TurnLabelWriter = createLocalTurnLabelWriter(async (threadId) => {
    if (closed) return undefined;
    let access;
    try {
      access = await accessOfThread(threadId);
    } catch (error: unknown) {
      options.warn?.(`[每輪標籤] thread "${threadId}" 的擁有者讀不了：${errorChain(error)}`);
      return mayOpenLater(error) ? 'unavailable' : 'cannot_open';
    }
    if (access === undefined) return undefined;
    if (closed) return undefined;
    // 為了更正或補標才載進來的，用完而且閒著就當場撤出，不等閒置逐出：補標一次走過很多條，不撤會把 `maxThreads` 的名額占滿。
    const wasLive = threads.has(threadId);
    httpInFlight.set(threadId, (httpInFlight.get(threadId) ?? 0) + 1);
    touchThread(threadId);
    let released = false;
    const drop = (): void => {
      if (released) return;
      released = true;
      const left = (httpInFlight.get(threadId) ?? 1) - 1;
      if (left <= 0) httpInFlight.delete(threadId);
      else httpInFlight.set(threadId, left);
      touchThread(threadId);
    };
    try {
      const state = await threadFor(threadId, undefined, access.profile, access.owner);
      const release = async (): Promise<void> => {
        drop();
        if (!wasLive && ready.get(threadId) === state && isIdle(threadId, state)) {
          await evictThread(threadId, state);
        }
      };
      return { log: state.pump.sessionLog, labels: state.turnLabels, release };
    } catch (error: unknown) {
      drop();
      options.warn?.(`[每輪標籤] thread "${threadId}" 載入不了：${errorChain(error)}`);
      return mayOpenLater(error) ? 'unavailable' : 'cannot_open';
    }
  });

  /**
   * 對話行程那一側的放手寫入方：停、等閒置、撤出，回來時寫租約已放掉。等不到閒置或撤不出去回 500，不硬撤。
   */
  async function releaseRoute(threadId: string): Promise<Response> {
    try {
      await releaseThreadWriter(threadId, new WriterExitLimit());
      return new Response(null, { status: 204 });
    } catch (error: unknown) {
      options.warn?.(`[刪除] thread "${threadId}" 放手寫入方失敗：${errorChain(error)}`);
      return new Response('release failed', { status: 500 });
    }
  }

  /**
   * 前台搜尋之前請這條 thread 排空。只動落盤，**不經 `holdThread`、不推最後活動時間**：搜尋不是這條 thread 的活動，
   * 不能讓監督行程因為有人在搜而晚收它。還沒建好、或已離開 `ready`（行程收尾：`close()` 先清 `ready`，最後一次排空在之後的 `dispose`）的回 204。
   * 寫不出去回 500，前台照舊冷讀。
   */
  async function flushRoute(threadId: string): Promise<Response> {
    const state = ready.get(threadId);
    if (state === undefined) return new Response(null, { status: 204 });
    try {
      await state.flushPending();
    } catch (error: unknown) {
      options.warn?.(`[搜尋] thread "${threadId}" 排空失敗：${errorChain(error)}`);
      return new Response('flush failed', { status: 500 });
    }
    return new Response(null, { status: 204 });
  }

  /** 圍欄與身分：過了回這個請求的身分，沒過回要回的回應。 */
  function admitted(headers: Headers, pathname: string): WirePrincipal | Response {
    // 在任何路徑判斷之前：404 的路徑一樣不回答不信任的來源。見 `request-trust.ts`。
    if (!isTrustedWireRequest(headers, options.trustedHosts, options.bindHost, options.scheme)) {
      return new Response('untrusted host or origin', { status: 403 });
    }
    // 同一個位置、排在圍欄之後：不存在的路徑一樣先要身分。見 `browser-auth.ts`。
    const principal = options.auth.authenticate(headers);
    if (principal === undefined || !principalMayReach(principal, pathname)) {
      return new Response('unauthorized', {
        status: 401,
        headers: { 'cache-control': 'no-store' },
      });
    }
    // 登入是有效的、只是這個角色不能打：回 403 不回 401，web 把 401 當成登入失效、導回登入頁。
    if (principal.kind === 'account' && !roleMayReach(principal.role, pathname)) {
      return new Response('forbidden', {
        status: 403,
        headers: { 'cache-control': 'no-store' },
      });
    }
    return principal;
  }

  return {
    admit(headers, pathname) {
      const result = admitted(headers, pathname);
      return result instanceof Response ? result : undefined;
    },
    embedRefusal: embedRequestRefusal,
    accountRefusal: accountRequestRefusal,
    commandRefusal,
    turnLabels: turnLabelWriter,
    threadAccess: accessOfThread,
    async handle(request) {
      const { pathname } = new URL(request.url);
      const principal = admitted(request.headers, pathname);
      if (principal instanceof Response) return principal;
      const unbound = notBound(request);
      if (unbound !== undefined) return unbound;
      const internal = internalRoute(request, pathname, principal);
      if (internal !== undefined) return internal;
      // **請求計數在這裡、同步 +1**：早於讀本文的 `await`、早於 `threadFor`，連 thread 還不在記憶體裡的請求也算。
      // 閒置逐出看這個數字，才不會落在 `run.start` 讀完本文、等附件、`pump.submit` 之間。
      const held = holdThread(request);
      const embedded = withoutEmbedPrefix(pathname);
      const dispatch = (): Promise<Response> =>
        embedded === undefined
          ? dispatchRequest(request, pathname, 'full', principal)
          : dispatchRequest(request, embedded, 'embed', principal);
      try {
        return await (options.frontClosing?.(request.headers) === true
          ? frontClosingScope.run(true, dispatch)
          : dispatch());
      } finally {
        held?.();
      }
    },
    sweepIdle,
    releaseWriter: releaseThreadWriter,
    idleState: (threadId) => {
      const state = ready.get(threadId);
      if (state !== undefined)
        return { idle: isIdle(threadId, state), lastActiveAt: state.lastActiveAt };
      const since = threads.has(threadId) ? undefined : unbuiltSince.get(threadId);
      return since === undefined
        ? undefined
        : { idle: (httpInFlight.get(threadId) ?? 0) === 0, lastActiveAt: since };
    },
    open: async (threadId) => {
      // 磁碟上還沒有的不先建：設定檔與擁有者要照第一個請求的路由與身分記（`threadOrError`），先用 `full` 建起來，嵌入版就再也開不了它。
      if (
        !threads.has(threadId) &&
        options.storedAccess !== undefined &&
        (await options.storedAccess(threadId)) === undefined
      ) {
        unbuiltSince.set(threadId, now());
        return;
      }
      await threadFor(threadId);
    },
    threadCount: () => threads.size + closing.size,
    closingCount: () => closing.size,
    liveThreads: () =>
      [...ready].map(([threadId, state]) => ({
        threadId,
        log: state.pump.sessionLog,
        header: state.storedHeader(),
      })),
    flushThread: async (threadId) => ready.get(threadId)?.flushPending(),
    runningThreads: () =>
      [...ready].filter(([, state]) => state.pump.agentRunning).map(([threadId]) => threadId),
    liveSessionEvents: (sessionId) => {
      for (const state of ready.values()) {
        for (const { log } of state.pump.sessions.list()) {
          if (log.sessionId === sessionId) return log.events;
        }
      }
      return undefined;
    },
    isClosing: () => closed,
    stopAdmission: () => {
      admissionStopped = true;
    },
    async close() {
      // 計時器先停、之後的掃描一律不動作；已經在撤的等它撤完——撤到一半就收線的話，那條的寫租約與子行程沒人收。
      closed = true;
      if (sweeper !== undefined) clearInterval(sweeper);
      if (embedScan !== undefined) clearInterval(embedScan);
      embedScan = undefined;
      for (const entry of [...embedStreams]) entry.end({ by: 'server' });
      await Promise.all([...closing.values()]);
      // 全域下行先收：它不屬於任何一條 thread，下面那幾條 pump 收掉也不會讓它結束。
      feed.close();
      const opened = [...threads.entries()];
      threads.clear();
      ready.clear();
      receipts.clear();
      // 還在建的那些也要等——`createAgent` 已經開了資源，只是還沒交出來。
      const settled = await Promise.all(
        opened.map(async ([threadId, thread]) => ({
          threadId,
          state: await thread.catch(() => undefined),
        })),
      );
      for (const { state } of settled) {
        state?.pump.close();
      }
      // **每條 thread 都收完，再把失敗聚合起來拒絕**（`Promise.allSettled`）。
      // message 嵌入每條 thread 的 id 與原因鏈：呼叫端只印 `error.message`。
      const results = await Promise.allSettled(settled.map(({ state }) => state?.dispose()));
      const failures: Error[] = [];
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected') {
          failures.push(
            new Error(`thread "${settled[index]!.threadId}" 收尾失敗`, { cause: result.reason }),
          );
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `${String(failures.length)} 條 thread 收尾失敗：${failures.map(errorChain).join('; ')}`,
        );
      }
    },
  };
}
