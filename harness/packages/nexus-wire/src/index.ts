/**
 * `@nexus/wire`——`web` 與 agent 之間那條線的協定層。
 *
 * 存在的唯一理由是它有兩個消費者：Node 那端的 pump 與 handler 在 `@nexus/harness`，
 * 瀏覽器那端在 `web`，而封包、SSE 編解碼、route 與 channel 白名單兩邊必須是同一份。
 * 這個入口沒有 Node 那側的執行期相依，所以把它拉進
 * 瀏覽器不會順手把 Node 那半邊拖進去。唯一的值層相依是 zod：`channel-schema.ts` 與 `uplink-result-schema.ts` 的宣告，
 * client 在執行期拿它們驗回應與下行框（`wire-parse.ts`），所以 zod 跟著 client 進瀏覽器的包。
 *
 * 形狀與未採納清單見開發計劃第 7 節決策 6。
 */

export type {
  ChannelEvent,
  InputRequestedData,
  InterruptPayload,
  LifecycleData,
  MessagesData,
  ToolFigureData,
  ToolsData,
  WireJson,
} from './channel-schema.js';
export type {
  Command,
  CommandResponse,
  CustomEvent,
  Event,
  ProcessDownEvent,
  ThreadDeathCause,
  EventStreamRequest,
  FeedbackDeleteCommand,
  FeedbackDeleteResult,
  FeedbackListResult,
  FeedbackMethod,
  FeedbackPutCommand,
  FeedbackPutResult,
  FeedbackRecordCommand,
  QueueSteerAction,
  QueueUpdateAction,
  RpcMethod,
  PageContext,
  RunStartMode,
  SlashDescriptor,
  SlashListResult,
  SlashMethod,
  SkillEntry,
  SkillListResult,
  SlashRunResult,
  ThreadFeedFrame,
  ThreadHistoryQuery,
  ThreadHistoryResponse,
  TrajectoryTurnResponse,
  ThreadHistoryResult,
  ThreadListResponse,
  ThreadListResult,
  ThreadSearchItem,
  ThreadSearchResponse,
  ThreadSearchResult,
  ThreadArchivedFrame,
  ThreadPinnedFrame,
  ThreadRemovedFrame,
  ThreadSummary,
  UplinkMethod,
  WireChannel,
  WireFeedbackCategory,
  WireFeedbackItem,
  WireFeedbackRating,
  WireErrorCode,
  WireErrorResponse,
} from './protocol.js';
export type {
  DeliverableBytes,
  DeliverableFilePage,
  DeliverableFileStat,
  DeliverableMethod,
  DeliverableReadBytesParams,
  DeliverableReadBytesResult,
  DeliverableReadError,
  DeliverableReadParams,
  DeliverableReadResult,
  DeliverableRefusalCode,
  DeliverablesPresentedPayload,
  WirePresentedFile,
} from './deliverables.js';
export {
  DELIVERABLE_READ_BYTES_METHOD,
  DELIVERABLE_READ_METHOD,
  DELIVERABLES_PRESENTED,
  decodeBinaryResult,
  encodeBinaryResult,
  isBinaryResponse,
  isDeliverableMethod,
} from './deliverables.js';
export type {
  InputRespondResult,
  QueueUpdateResult,
  RunCancelResult,
  RunStartResult,
  SubagentInterruptResult,
  SubagentSendResult,
  UplinkErrorCode,
  UplinkResults,
} from './uplink-results.js';
export type { CustomFrameData, CustomFrameName, CustomFramePayloads } from './custom-frame.js';
export type {
  AttachmentReadResponse,
  ImageMediaType,
  PromptAttachment,
  WireAttachmentRef,
  UploadResponse,
} from './attachments.js';
export {
  ATTACHMENT_NOT_FOUND,
  IMAGE_MEDIA_TYPES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGES_PER_MESSAGE,
  MAX_MESSAGE_IMAGE_BYTES,
  MODEL_DOES_NOT_SUPPORT_IMAGES,
  UPLOAD_NAME_PARAM,
  uploadPath,
} from './attachments.js';
export type {
  ModelCatalog,
  ModelCatalogModel,
  ModelCatalogResult,
  ModelMethod,
  ModelSelection,
  ModelSelectionState,
  ModelSelectResult,
  ModelUnavailable,
} from './model-selection.js';
export { isModelMethod, MODEL_SELECTION_PROJECTION_KEY } from './model-selection.js';
export type {
  ThreadActivityKind,
  DeletedThread,
  ThreadDeleteError,
  ThreadRestoreError,
  ThreadForkResult,
  ThreadManagementMethod,
  ThreadRenameResult,
} from './thread-management.js';
export { isThreadManagementMethod, THREAD_MANAGEMENT_METHODS } from './thread-management.js';
export type {
  AccountAction,
  AccountAdminError,
  AccountErrorResponse,
  AccountListEntry,
  AccountListResponse,
  AccountOkResponse,
  AccountRole,
  AccountSummary,
  CreateAccountRequest,
  ResetTokenResponse,
} from './accounts.js';
export {
  ACCOUNT_ACTIONS,
  ACCOUNT_PASSWORD_PATH,
  ACCOUNT_ROLES,
  ACCOUNTS_PATH,
  accountActionPath,
  parseAccountActionPath,
} from './accounts.js';
export type { SubagentKind, SubagentListResult, SubagentMention } from './subagent-list.js';
export {
  isSubagentListMethod,
  isSubagentMention,
  mentionField,
  SUBAGENT_LIST_METHOD,
} from './subagent-list.js';
export { AUTH_FAILURE_CODE, AUTH_FAILURE_MESSAGE, turnFailureText } from './turn-failure.js';
export { LLM_RETRY, LLM_RETRY_STARTED } from './llm-retry.js';
export type { WireLlmRetry } from './llm-retry.js';
export { MESSAGE_DISCARD } from './message-discard.js';
export { replyDigest } from './reply-digest.js';
export {
  HOST_TOOL_INTERRUPT_KIND,
  HOST_TOOL_LIMITS,
  HOST_TOOL_NAME_PATTERN,
  HOST_TOOL_PREFIX,
  HOST_TOOL_TIMEOUT_ERROR,
  hostToolResponseProblem,
  hostToolResultProblem,
  hostToolsProblem,
} from './host-tools.js';
export type {
  HostToolDeclaration,
  HostToolInterruptPayload,
  HostToolResponse,
} from './host-tools.js';
export type {
  PermissionCatalog,
  PermissionCatalogResult,
  PermissionSelection,
  PresetOption,
} from './permission-presets.js';
export {
  CUSTOM_PRESET,
  isPermissionMethod,
  PERMISSIONS_PROJECTION_KEY,
} from './permission-presets.js';
export { createDeliverableClient } from './deliverable-client.js';
export type {
  WorkspaceChangedFile,
  WorkspaceChangesPayload,
  WorkspaceChangesSummary,
  WorkspaceDiffHunk,
  WorkspaceFileDiff,
} from './workspace-changes.js';
export {
  changesDiffPath,
  changesDiffUrl,
  changesSummaryPath,
  changesSummaryUrl,
  isChangesDiff,
  isChangesSummary,
  WORKSPACE_CHANGES,
} from './workspace-changes.js';
export type { FileReferenceCandidate, FileReferenceListResponse } from './file-references.js';
export { fileReferencesPath } from './file-references.js';
export type {
  SessionReferenceCandidate,
  SessionReferenceListResponse,
  SessionReferenceListResult,
} from './session-references.js';
export {
  DEFAULT_SESSION_REFERENCE_CANDIDATE_LIMIT,
  decodeSessionReferenceUri,
  encodeSessionReferenceUri,
  formatSessionReferenceMention,
  MAX_SESSION_REFERENCES,
  parseSessionReferenceText,
  SessionReferenceError,
  sessionReferencesPath,
} from './session-references.js';
export type {
  ModelUsagePayload,
  WireContextMeasure,
  WireContextPressure,
  WireSummaryThreshold,
} from './context-pressure.js';
export { CONTEXT_MEASURE, MODEL_USAGE } from './context-pressure.js';
export type { CompactionPayload } from './compaction.js';
export type {
  GoalPauseResult,
  GoalPauseState,
  GoalPayload,
  WireGoal,
  WireGoalActivation,
  WireGoalPhase,
} from './goal.js';
export type { PlanModePayload } from './plan-mode.js';
export type { WireProjection } from './projection.js';
export type { TodosPayload, WireTodoItem } from './todos.js';
export type {
  AgentMessagePayload,
  InboxPayload,
  SettleNoticePayload,
  WireClaimedInput,
  WireClaimedTurnInput,
  WireQueuedInput,
  WireSessionReference,
  WireSettleReason,
} from './inbox.js';
export {
  AGENT_MESSAGE,
  INBOX,
  SETTLE_NOTICE,
  SETTLE_REASONS,
  isSettleReason,
  isTurnStopCause,
} from './inbox.js';
export type { TitlePayload } from './title.js';
export { SUBAGENT_STATUS } from './subagent-status.js';
export { SUBAGENT_CATALOG } from './subagent-catalog.js';
export type { SubagentCatalogPayload } from './subagent-catalog.js';
export type { SubagentStatusPayload } from './subagent-status.js';
export { COMPACTION } from './compaction.js';
export { GOAL, GOAL_ACTIVATION, isGoalMethod } from './goal.js';
export { PLAN_MODE } from './plan-mode.js';
export { PROJECTION, PROJECTION_KEY_PATTERN } from './projection.js';
export { TITLE } from './title.js';
export { IMAGE_OFFLOAD } from './image-offload.js';
export type { ImageOffloadItem, ImageOffloadPayload } from './image-offload.js';
export { TODOS } from './todos.js';
export type { WireSessionStats, WireTokenUsage } from './session-totals.js';
export {
  STATS_LEDGER_PROJECTION,
  STATS_LEDGER_VERSION,
  USAGE_LEDGER_PROJECTION,
  USAGE_LEDGER_VERSION,
  outputTokensPerSecondOf,
  sessionStatsOf,
  tokenUsageOf,
} from './session-totals.js';
export {
  answersUnknownOutcome,
  INTERRUPT_ALREADY_ANSWERED,
  parseUnknownOutcomeParams,
  UNKNOWN_OUTCOME_CHOICES,
  UNKNOWN_OUTCOME_KIND,
} from './unknown-outcome.js';
export type {
  UnknownOutcomeAnswer,
  UnknownOutcomeChoice,
  UnknownOutcomeParams,
  UnknownOutcomeResponse,
} from './unknown-outcome.js';
export { MCP_WAITING_PROJECTION, MCP_WAITING_VERSION, mcpWaitingOf } from './mcp-waiting.js';
export {
  HISTORY_PAGE_MAX_BYTES,
  HISTORY_PAGE_MESSAGES,
  historyEntryId,
  historyPath,
  subagentHistoryPath,
  trajectoryTurnPath,
  isFeedbackMethod,
  isQueueUpdateMethod,
  isSubagentMethod,
  QUEUE_ITEM_NOT_FOUND,
  QUEUE_UPDATE_METHOD,
  REQUEST_ID_MAX_LENGTH,
  RPC_PARAM_KEYS,
  RPC_PARAMS_NOT_IMPLEMENTED,
  RUN_START_MODES,
  SKILL_METHODS,
  STEER_UNAVAILABLE,
  SUBAGENT_AT_CAPACITY,
  SUBAGENT_CLOSED,
  SUBAGENT_INTERRUPT_METHOD,
  SUBAGENT_NOT_FOUND,
  TURN_NOT_FOUND,
  SUBAGENT_SEND_METHOD,
  THREAD_AT_CAPACITY,
  SERVER_CLOSING,
  PROCESS_DOWN_METHOD,
  THREAD_DEATH_CAUSES,
  THREAD_PROCESS_DOWN,
  INVALID_RESPONSE,
  THREAD_HISTORY_TOO_DEEP,
  THREAD_IS_SUBAGENT,
  THREAD_NOT_BOUND,
  THREAD_NOT_EMBEDDED,
  THREAD_NOT_OWNED,
  THREAD_LOG_BUSY,
  THREAD_DELETED,
  THREAD_LOG_TOO_LARGE,
  THREAD_ROOT_MISMATCH,
  THREAD_WRITER_HELD,
  THREAD_FEED_PATH,
  THREAD_SEARCH_PATH,
  THREAD_SEARCH_QUERY_MAX_LENGTH,
  THREAD_SEARCH_RESULT_LIMIT,
  THREAD_SEARCH_SNIPPET_MAX_CODE_POINTS,
  THREADS_PATH,
  DELETED_THREADS_PATH,
  EMBED_PATH_PREFIX,
  WIRE_CHANNELS,
  channelOfMethod,
  commandPath,
  errorResponse,
  eventId,
  isRpcMethod,
  isRunCancelMethod,
  isSkillMethod,
  isSlashMethod,
  isThreadFeedFrame,
  isWireChannel,
  streamPath,
  paramsDeclarationProblem,
  successResponse,
  unknownParamKeys,
} from './protocol.js';

export { decodeSseData, decodeSseStream, encodeSseData, encodeSseFrame } from './sse.js';
export { canonicalClientTimeZone } from './time-zone.js';

export type {
  AiEntry,
  AnswerEntry,
  Attribution,
  BackgroundSubagentMeta,
  AgentMessageEntry,
  CompactionEntry,
  ConversationEntry,
  DeliverablesEntry,
  ConversationState,
  ConversationStatus,
  DecisionEntry,
  HumanEntry,
  NoticeEntry,
  PendingApproval,
  PendingHostCall,
  PendingInput,
  PendingQuestion,
  PendingUnknownOutcome,
  QuestionOrigin,
  QuestionItem,
  ToolEntry,
  ToolFigure,
  TurnStopCause,
} from './conversation.js';
export {
  APPROVAL_PENDING_KIND,
  DELEGATION_TOOL_NAMES,
  DIAGRAM_TOOL_NAME,
  FIGURE_MAX_BYTES,
  parseToolFigure,
  isBackgroundSubagentMeta,
  QUESTION_PENDING_KIND,
  UNKNOWN_OUTCOME_PENDING_KIND,
  UNFINISHED_TOOL_CODE,
  UNFINISHED_TOOL_TEXT,
  answerResponse,
  appendAnswers,
  appendQuestionCancel,
  appendQuestionDecline,
  cancelResponse,
  declineResponse,
  appendDecision,
  emptyConversation,
  settleHostCall,
  settleUnknownOutcome,
  isApprovalPending,
  isQuestionPending,
  prependEntries,
  reduceAll,
  reduceConversation,
  restoreReply,
  uniformDecisions,
} from './conversation.js';

export type {
  CommandOutcome,
  FeedbackOutcome,
  FileReferenceListOutcome,
  SessionReferenceListOutcome,
  SlashListOutcome,
  SlashRunOutcome,
  ThreadEventsOutcome,
  ThreadHistoryOutcome,
  ThreadLogDownload,
  TrajectoryTurnOutcome,
  ThreadListOutcome,
  ThreadSearchOutcome,
  UploadOutcome,
  UplinkResult,
  WireClient,
} from './client.js';
export { createWireClient } from './client.js';
export { WIRE_MUX_PATH, createMuxFetch, isMuxRoute, parseMuxClientMessage } from './mux.js';
export type { MuxClientMessage, MuxServerMessage, MuxSocket } from './mux.js';
export { UplinkTransportError } from './uplink-error.js';
export { WireRejectedError } from './rejected-error.js';
export { WireProtocolError } from './protocol-error.js';
export type {
  RequestHeaderSnapshot,
  RequestSnapshotsView,
  RequestSystemSnapshot,
  TrajectoryCall,
  TrajectoryApproval,
  TrajectoryApprovalOutcome,
  TrajectoryDecision,
  TrajectoryDigest,
  TrajectoryEnd,
  TrajectoryInput,
  TrajectoryReply,
  TrajectoryRetry,
  TrajectoryTool,
  TrajectoryTurn,
  TrajectoryTurnDetail,
  TrajectoryTurnKind,
  TrajectoryTurnQuery,
  TrajectoryView,
} from './trajectory.js';
export {
  REQUEST_SNAPSHOTS_KEEP,
  REQUEST_SNAPSHOTS_PROJECTION,
  REQUEST_SNAPSHOTS_VERSION,
  REQUEST_SYSTEM_MAX_CHARS,
  TRAJECTORY_CALL_TOOLS_CAP,
  TRAJECTORY_DETAIL_TURNS,
  TRAJECTORY_DIGEST_CAP,
  TRAJECTORY_PREVIEW_CHARS,
  TRAJECTORY_PROJECTION,
  TRAJECTORY_TURN_CALLS_CAP,
  TRAJECTORY_TURN_LIST_CAP,
  TRAJECTORY_VERSION,
  turnEndKindOf,
} from './trajectory.js';
export type {
  ThreadEventsPage,
  ThreadEventsQuery,
  ThreadEventsResponse,
  ThreadRawEvent,
} from './thread-events.js';
export {
  THREAD_EVENTS_PAGE_MAX,
  THREAD_LOG_MEDIA_TYPE,
  ThreadEventsPageSchema,
  readThreadEventsPage,
  threadEventsPath,
  threadLogFileName,
  threadLogPath,
} from './thread-events.js';
export type {
  TokenMeterEarlier,
  TokenMeterEnd,
  TokenMeterLink,
  TokenMeterModelRow,
  TokenMeterModelsOther,
  TokenMeterSpan,
  TokenMeterToolRow,
  TokenMeterToolsOther,
  TokenMeterTurn,
  TokenMeterView,
} from './token-meter.js';
export {
  TOKEN_METER_CALIBER,
  TOKEN_METER_LINKS_CAP,
  TOKEN_METER_MODELS_CAP,
  TOKEN_METER_PROJECTION,
  TOKEN_METER_TOOL_NAMES_CAP,
  TOKEN_METER_TURNS_KEEP,
  TOKEN_METER_VERSION,
} from './token-meter.js';
export type { ThreadListQuery } from './thread-list-query.js';
export {
  THREAD_LIST_IDS_MAX,
  pageThreadList,
  parseThreadListQuery,
  threadTitleMatches,
} from './thread-list-query.js';
export {
  APPROVAL_DEFAULT_REASON_TEMPLATE,
  APPROVAL_REJECTED_TEMPLATE,
  COMMAND_GRAMMAR_DESCRIPTORS,
  COMMAND_TOKEN_CASES,
  EXIT_PLAN_MODE_TOOL_NAME,
  EXTERNAL_MCP_CONTENT_NOTICE,
  MODEL_TOOL_NAMES,
  MODEL_TOOL_TEXT,
  PARTIAL_OUTPUT_HEADING,
  PLAN_FEEDBACK_PREFIX,
  PLAN_KEEP_PLANNING_MESSAGE,
  PLAN_REVIEW_DISMISSED_MESSAGE,
  RUNS_WHILE_BUSY_CASES,
  SUBAGENT_MAX_TOKENS_REASON,
  TURN_TIMEOUT_REASON,
} from './harness-facts.js';
export type {
  ConversationFilter,
  ConversationHistoryQuery,
  ConversationHistoryResponse,
  ConversationHit,
  ConversationOutcome,
  ConversationOwner,
  ConversationRating,
  ConversationRouteError,
  ConversationSearchBatch,
  ConversationSearchBuilding,
  ConversationSearchRequest,
  ConversationSearchResponse,
  ConversationSearchSettings,
  ConversationSearchSummary,
  ConversationSearchUnavailable,
  ConversationTurn,
  ConversationTurnLabel,
  ConversationTurnsRequest,
  ConversationTurnsResponse,
} from './conversation-search.js';
export {
  CONVERSATION_BATCH_SIZE,
  CONVERSATION_HISTORY_PATH,
  CONVERSATION_OUTCOMES,
  CONVERSATION_RATINGS,
  CONVERSATION_SEARCH_PATH,
  CONVERSATION_TURNS_PATH,
  ConversationFilterSchema,
  ConversationSearchRequestSchema,
  ConversationTurnsRequestSchema,
} from './conversation-search.js';
export type { UsagePoint, UsageStatsReady, UsageStatsResponse, UsageTopic } from './usage-stats.js';
export { USAGE_STATS_PATH } from './usage-stats.js';
export type {
  McpAdminRouteError,
  McpConnection,
  McpConnectionStatus,
  McpServerAction,
  McpServerActionName,
  McpServerList,
  McpServerState,
} from './mcp-admin.js';
export {
  MCP_CONNECTION_STATUSES,
  MCP_SERVER_ACTIONS,
  MCP_SERVERS_PATH,
  McpConnectionSchema,
  McpServerActionSchema,
} from './mcp-admin.js';
export type {
  LabelBackfillCommand,
  LabelBackfillJob,
  LabelBackfillOutcome,
  LabelBackfillPreview,
  LabelBackfillPreviewResponse,
  LabelBackfillRouteError,
  LabelBackfillState,
  LabelBackfillStatus,
} from './label-backfill.js';
export {
  LABEL_BACKFILL_OUTCOMES,
  LABEL_BACKFILL_PATH,
  LABEL_BACKFILL_PREVIEW_PATH,
  LabelBackfillCommandSchema,
} from './label-backfill.js';
export type {
  TurnLabelCorrect,
  TurnLabelCorrectionResponse,
  TurnLabelRouteError,
  TurnLabelStatus,
  TurnTopic,
  TurnTopicAction,
  TurnTopicList,
  TurnTopicsPut,
} from './turn-labels.js';
export {
  isActiveTopic,
  MAX_ACTIVE_TOPICS_BYTES,
  MAX_LABELS_PER_TURN,
  MAX_LISTED_TOPICS,
  MAX_TOPIC_LABEL_LENGTH,
  MAX_TURN_TOPICS,
  OTHER_TOPIC_ID,
  OTHER_TOPIC_LABEL,
  resolveTopicIds,
  TOPIC_ID_PATTERN,
  topicLabelKey,
  TURN_LABEL_CORRECTIONS_PATH,
  TURN_LABEL_STATUSES,
  TURN_TOPICS_PATH,
  TurnLabelCorrectSchema,
  TurnTopicActionSchema,
  TurnTopicListSchema,
  TurnTopicSchema,
  TurnTopicsPutSchema,
  UNLABELED_LABEL,
} from './turn-labels.js';
export type {
  UnknownOutcomeCurrent,
  UnknownOutcomeItem,
  UnknownOutcomePayload,
} from './unknown-outcome-question.js';
export { readUnknownOutcomePayload } from './unknown-outcome-question.js';
