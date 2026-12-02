/**
 * `@nexus/core`——NexusPlugin 契約與 fold。
 *
 * 這裡是純轉換層：只產出參數，不呼叫 `createDeepAgent`。那一次呼叫住在
 * `harness/apps/harness`，而且只有那一個地方。
 */

export { NEXUS_CORE_VERSION } from './version.js';

export type {
  EntryManifest,
  NexusPlugin,
  PluginEntry,
  PluginManifest,
  PluginOrigin,
  ResolvedPluginEntry,
  EntryResolution,
} from './plugin.js';
export {
  entryManifestSchema,
  pluginManifestSchema,
  parseEntry,
  parseEntryConfig,
  resolveEntries,
  resolveEntriesPerEntry,
  formatOrigin,
} from './plugin.js';

export type {
  ConfigSchemaLoss,
  ConfigSchemaLossKind,
  ConfigSchemaResult,
  ConfigSchemaStatus,
  JsonSchemaDocument,
} from './config-schema.js';
export { configToJsonSchema } from './config-schema.js';

export type { AgentCheckpointer, AgentMiddleware, AgentModel, AgentStore } from './base-types.js';

export type {
  ToolExecution,
  PreToolDecision,
  PreToolListener,
  ApprovalChannel,
  ChannelForThread,
  PlanReviewIntent,
  QuestionAnswerItem,
  QuestionInterruptItem,
  QuestionInterruptPayload,
  QuestionReply,
} from './approval.js';
export {
  APPROVAL_POLICIES,
  APPROVAL_POLICY_SERVICE,
  ApprovalPolicyController,
  approvalPolicyOnResume,
  DEFAULT_APPROVAL_POLICY,
  isApprovalPolicy,
  recordedApprovalPolicy,
} from './approval-policy.js';
export {
  APPROVAL_POLICY_ASK_SENTENCE,
  APPROVAL_POLICY_BACKGROUND_SENTENCE,
  APPROVAL_POLICY_NEVER_SENTENCE,
  APPROVAL_POLICY_PROMPT_MIDDLEWARE_NAME,
  approvalPolicySection,
  approvalPolicySentence,
  createApprovalPolicyPromptMiddleware,
} from './approval-policy-prompt.js';
export type {
  ApprovalPolicySource,
  ApprovalPolicySwitchOutcome,
  ApprovalPolicyValue,
} from './approval-policy.js';
export {
  APPROVAL_GATE_MIDDLEWARE_NAME,
  APPROVAL_GATE_PLUGIN_NAME,
  approvalGatePlugin,
  APPROVAL_INTERRUPT_KIND,
  QUESTION_INTERRUPT_KIND,
  CHANNEL_FOR_THREAD_SERVICE,
  CHANNEL_SERVICE,
  createApprovalGateMiddleware,
  deriveApprovalChannel,
  runApprovalGate,
} from './approval.js';

export type {
  CommandDefinition,
  CommandDescriptor,
  CommandInputDescriptor,
  CommandInvocation,
  CommandResult,
} from './commands.js';
export { COMMAND_NAME_PATTERN, normalizeCommandDefinition } from './commands.js';

export type {
  GoalBlockReason,
  GoalChangeMeta,
  GoalClearChangeMeta,
  GoalId,
  GoalOperation,
  GoalPhase,
  GoalRef,
  GoalSnapshot,
  GoalSnapshotChangeMeta,
} from './goal.js';
export { GOAL_CHANGE_VERSION, goalId } from './goal.js';

export type { TodoItem, TodoStatus } from './todo.js';
export type { PresentedFile } from './deliverables.js';
export { TODO_STATUSES } from './todo.js';
export type {
  InboxSplice,
  InboxState,
  InboxTarget,
  PromptRequestMatch,
  QueuedInput,
  QueuedInputSource,
  SubagentSettleReason,
} from './inbox.js';
export { EMPTY_INBOX, findPromptRequest, foldInbox, spliceInbox } from './inbox.js';

export type {
  SandboxDenial,
  SandboxGrant,
  SandboxGrantLedger,
  SandboxMode,
  SandboxModeSource,
} from './sandbox.js';
export {
  hostPathOf,
  isSandboxMode,
  isUnderAnyPrefix,
  SANDBOX_MODES,
  SHARED_WORKSPACE_SERVICE,
  virtualPathOf,
  WORKSPACE_CAPABILITY,
  WORKSPACE_ROOT_SERVICE,
} from './sandbox.js';

export type { NamedEntry, DuplicateErrorFactory } from './entries.js';
export { AnonymousEntries, NamedEntries, CapabilitySet } from './entries.js';

export type {
  PluginRegistry,
  InternalPluginRegistry,
  DisabledEntryView,
  ToolRegistrationPoint,
  SubAgentRegistrationPoint,
  NexusSubAgent,
  CreateRegistryOptions,
  CapabilityRegistrationPoint,
  ServiceRegistrationPoint,
  NexusServices,
  KnownServiceName,
  BackendRegistrationPoint,
  MiddlewarePlacement,
  MiddlewareRegistrationPoint,
  MiddlewareRegistration,
  PermissionRegistrationPoint,
  DenyRule,
  ApprovalRegistrationPoint,
  SkillSourceRegistrationPoint,
  MemorySourceRegistrationPoint,
  PromptSectionRegistrationPoint,
  LifecycleRegistrationPoint,
  BoundPluginLogger,
  PluginLogger,
  PluginWarningExporter,
  PluginWarning,
  InvariantRegistrationPoint,
  TelemetryRegistrationPoint,
  CommandRegistrationPoint,
  SessionRegistrationPoint,
  ProjectionRegistrationPoint,
  EventRegistrationPoint,
  SessionLookup,
  BoundPick,
  PickBoundOptions,
  SpawnLink,
  Disposer,
  RegisterOptions,
  RootOnlyRefusal,
  ScopeKey,
} from './registry.js';
export {
  assertLoadableSkillsPath,
  createRegistry,
  pickBoundForCall,
  pickSessionForCall,
} from './registry.js';
export type {
  SkillCatalogEntry,
  SkillCatalogScan,
  SkillInvocationPolicy,
  SkillSourcesPlacement,
} from './skill-catalog.js';
export {
  isHumanSpeech,
  renderSkillInvocation,
  scanSkills,
  threadSkillSources,
} from './skill-catalog.js';
export type {
  DispatchMode,
  EventDispatcher,
  EventListenerInfo,
  EventName,
  EventOptions,
  EventSubscriber,
  Events,
} from './events.js';
export { EventBus, isBailed } from './events.js';
export type {
  CoreToolListeners,
  PipelineExecution,
  PipelinePostDecision,
  PipelinePreDecision,
  PipelineResult,
  PipelineResultShape,
  PipelineResultView,
} from './tool-pipeline.js';
export {
  createToolExecuteMiddleware,
  createToolPostExecuteMiddleware,
  createToolPreExecuteMiddleware,
} from './tool-pipeline.js';
export type {
  HookKind,
  HookStep,
  HookStepCell,
  HookStepResult,
  HookStepSpec,
} from './hook-step.js';
export { createHookStepMiddleware, HOOK_KINDS, hookStepOf, hookWith } from './hook-step.js';
export type {
  ToolCallNext,
  ToolCallResult,
  ToolCallSite,
  ToolCallStep,
  ToolCallSubstitute,
  ToolCallWrap,
} from './tool-call-step.js';
export {
  createToolCallStepMiddleware,
  toolCallStepOf,
  withToolCallStep,
  wrapToolCallWith,
} from './tool-call-step.js';
export type {
  ToolListCell,
  ToolListRequest,
  ToolListResult,
  ToolListStep,
} from './tool-list-step.js';
export {
  createToolListStepMiddleware,
  toolListCellOf,
  withToolListStep,
  wrapModelCallWith,
} from './tool-list-step.js';
export type {
  SystemPromptCell,
  SystemPromptPiece,
  SystemPromptRequest,
  SystemPromptStep,
} from './system-prompt-step.js';
export {
  applySystemPromptPieces,
  createSystemPromptStepMiddleware,
  systemPromptCellOf,
  systemPromptWrapWith,
  withSystemPromptStep,
} from './system-prompt-step.js';
export type {
  InjectionSourceBudget,
  InjectionSourceId,
  InjectionSourceKind,
} from './injection-budget.js';
export { INJECTION_SOURCE_BUDGETS, injectionLimitFor } from './injection-budget.js';
export { INJECTION_DEFERRED_BYTES_KEY, currentInjectionSources } from './injection-sources.js';
export type { InjectionSourceReport } from './injection-sources.js';
export type { ModelCallNext, ModelCallRequest, ModelCallStep } from './model-call-step.js';
export { modelCallStepOf, withModelCallStep, wrapModelCallFromStep } from './model-call-step.js';
export type { ToolAddition, ToolAdmission, ToolOverride } from './tool-resolution.js';
export {
  addedTools,
  originalToolOf,
  overriddenTools,
  toolDescriptionOf,
  toolNameOf,
} from './tool-resolution.js';
export { admittedTools } from './tool-resolution.js';
export {
  evictedToolResultText,
  stringifyToolContent,
  TOOL_RESULT_EVICTION_PREFIX,
  TOOL_RESULT_EVICTION_THRESHOLD_CHARS,
  toolResultEvictionPath,
  toolResultEvictionWrap,
} from './tool-result-eviction.js';
export { filesystemModelCallWrap, filesystemToolAdmission } from './filesystem-tool-admission.js';
export {
  HUMAN_MESSAGE_LIMIT_CHARS,
  HUMAN_MESSAGE_TOO_LARGE,
  humanMessageRejection,
  humanMessageText,
} from './human-message-admission.js';
export type { HostServices } from './host-services.js';
export { createHostServicesPlugin } from './host-services.js';
export type { FsFacts, FsService, FsServiceOptions } from './fs-service.js';
export { createFsService, FS_SERVICE } from './fs-service.js';
export { scrubbedParentEnv, SENSITIVE_ENV_PATTERN } from './child-env.js';
export {
  EXTERNAL_MCP_CONTENT_NOTICE,
  REFERENCE_RULE,
  REFERENCE_WARNING,
  SHARED_WORKSPACE_CONTENT_NOTICE,
} from './untrusted-content.js';
export { createSharedReadMarkListener } from './shared-read-mark.js';
export type { HostExitChild } from './host-exit-children.js';
export { trackHostExitChild } from './host-exit-children.js';
export {
  installProxyFromEnvironment,
  proxyEnvironmentForChild,
  resolveProxyPolicy,
} from './http-proxy/index.js';

export type { DropStage, DroppedEntry, LoadOptions, LoadResult } from './load.js';
export { loadPlugins } from './load.js';

export type { ToolEventSessions } from './containment.js';
export {
  classifyThrownToolError,
  CONTAINMENT_MIDDLEWARE_NAME,
  createContainmentMiddleware,
  declaredToolTimeoutMs,
  formatToolFailure,
  formatToolTimeout,
  isToolTimeout,
  resolveToolName,
} from './containment.js';

export {
  CONCURRENCY_SAFE_METADATA_KEY,
  createToolBarrierMiddleware,
  DEFAULT_PARALLEL_SAFE_TOOLS,
  isConcurrencySafe,
  TOOL_BARRIER_MIDDLEWARE_NAME,
} from './tool-barrier.js';

export type { OutputSchemaLookup } from './output-schema.js';
export {
  createOutputSchemaListener,
  formatSchemaViolation,
  formatValidatorFailure,
} from './output-schema.js';

export type {
  ImageBudget,
  ImageOccurrence,
  ImageOffloadDeps,
  ImageOffloadTarget,
} from './image-offload.js';
export {
  applyImageOffload,
  assertImageBudget,
  base64Length,
  createImageOffloadMiddleware,
  createImageOffloadRecoveryMiddleware,
  hasImageBlock,
  IMAGE_BUDGET_PROPERTY,
  IMAGE_OFFLOAD_MIDDLEWARE_NAME,
  IMAGE_OFFLOAD_RECOVERY_MIDDLEWARE_NAME,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  ImageOffloadRequiredError,
  imageOffloadRequiredOf,
  IMAGE_ORIGIN_KEY,
  imageBudgetOf,
  imageOccurrences,
  imageOriginOf,
  offloadedImagesOf,
  requiredImageOffload,
  selectImagesToOffload,
  stampImageOrigin,
} from './image-offload.js';
export type { ProjectedBlock } from './attachment-projection.js';
export {
  assumedFileLine,
  hasAttachmentBlocks,
  offloadedImageText,
  requestImageHandleText,
  rewriteAttachmentBlocks,
  summaryImageText,
  textOnlyImageText,
  unavailableImageText,
  unconvertibleImageText,
} from './attachment-projection.js';
export type {
  AttachmentRef,
  FileAttachmentRef,
  FileBlock,
  ImageAttachmentRef,
  ImageBlock,
  ImageMediaType,
} from './attachment-ref.js';
export {
  ATTACHMENTS_MODEL_PREFIX,
  attachmentBlock,
  attachmentRefOfBlock,
  fileHandleText,
  fileModelPath,
  IMAGE_TOKENS,
  isAttachmentRef,
  isFileBlock,
  isFileRef,
  isImageBlock,
  isImageRef,
} from './attachment-ref.js';

export type { LoggedMessage } from './logged-message.js';
export {
  fromLoggedMessage,
  toLoggedMessage,
  loggedContentBlocks,
  parsesLoggedToolCalls,
} from './logged-message.js';

export { readingEvent } from './event-read-error.js';
export type {
  DeriveOptions,
  DerivedConversation,
  UnreplayableReason,
} from './conversation-replay.js';
export {
  deriveConversation,
  isBlankContent,
  isBlankContentArray,
  isEmptyAssistant,
  TOOL_NOT_STARTED_TEXT,
  TOOL_OUTCOME_UNKNOWN_TEXT,
} from './conversation-replay.js';
export type {
  ContentBlock,
  MessageContent,
  NexusMessage,
  NexusMessageData,
  NexusToolCall,
} from './nexus-message.js';
export { nexusContent, nexusToolCalls } from './nexus-message.js';
export type { ConversationReplay, ReplayOptions } from './langchain-message-adapter.js';
export {
  humanMessageForTurnStart,
  isMachineMessage,
  replayConversation,
  toBaseMessage,
} from './langchain-message-adapter.js';
export type { ModelHistoryOptions } from './model-history.js';
export { ModelHistoryCache } from './model-history.js';

export type { ToolErrorInfo, ToolOutcome } from './tool-events.js';
export {
  APPROVAL_INVALID_REPLY,
  APPROVAL_NO_CHANNEL,
  APPROVAL_POLICY_NEVER,
  APPROVAL_REJECTED_BY_USER,
  approvalDenied,
  HarnessError,
  INVALID_ARGS,
  INVALID_TOOL_OUTPUT,
  markToolError,
  readToolOutcome,
  TOOL_ABORTED,
  TOOL_ABORTED_BEFORE_DISPATCH,
  TOOL_DENIED_BY_LISTENER,
  TOOL_ERROR_PREFIX,
  TOOL_NOT_STARTED,
  TOOL_OUTCOME_UNKNOWN,
  TOOL_TIMEOUT,
  toolCallIdOf,
  toolErrorOf,
  toolFeedback,
  toolRefusal,
  UNKNOWN_TOOL,
} from './tool-events.js';

export {
  createObservationListener,
  FILE_VERSION,
  noteReadVersion,
  OBSERVATION_POLICY_MIDDLEWARE_NAME,
  OBSERVATION_POLICY_PLUGIN_NAME,
  OBSERVATION_SECTION,
  observationPolicyPlugin,
  OBSERVED_EDIT_TOOL,
  OBSERVED_READ_TOOL,
  OBSERVED_WRITE_TOOL,
} from './observation.js';
export type { FileVersionLookup, FileVersionSource } from './observation.js';

// 檔案錯誤與讀到哪各是一對：監聽者或 middleware 開 ALS 槽、backend 的 Proxy 寫入，只掛一半會靜默失效。
// 兩對都只由 `foldRegistry` 組起來，主入口不公開半邊（#698）；core 以外要用時公開成對的單一入口。
export {
  currentToolCallSignal,
  FS_AMBIGUOUS_EDIT,
  FS_EDIT_NOT_FOUND,
  FS_NOT_FOUND,
  FS_NOT_REGULAR_FILE,
  FS_NOT_TEXT,
  FS_NO_SPACE,
  FS_PERMISSION_DENIED,
  FS_SANDBOX_DENIED,
  FS_TOOL_ERRORS_MIDDLEWARE_NAME,
  FS_TOOL_PRIMARY_METHOD,
  noteFsError,
  noteSandboxDenial,
  noteSearchError,
  noteSearchSkipped,
  SEARCH_ABORTED,
  SEARCH_FAILED,
  SEARCH_INVALID_PATTERN,
  SEARCH_RAW_OUTPUT_OVERFLOW,
} from './fs-tool-errors.js';
export type { FsErrorCode, SearchErrorCode } from './fs-tool-errors.js';

// glob pattern 的大括號上限：包 backend 的那一層只由 `foldRegistry` 掛，主入口只公開上限與錯誤字句。
export {
  GLOB_PATTERN_MAX_DEPTH,
  GLOB_PATTERN_MAX_EXPANSIONS,
  GLOB_PATTERN_MAX_LENGTH,
  GLOB_PATTERN_TOO_COMPLEX,
} from './glob-pattern-limit.js';

export type { SpillPolicyOptions, SpillRef, SpillSaveRequest, SpillStore } from './spill-policy.js';
export {
  formatSpillNotice,
  SPILL_POLICY_MIDDLEWARE_NAME,
  SPILL_RETRIEVAL_HINT,
} from './spill-policy.js';

// 搜尋結果的筆數上限（#735）也是一對（監聽者開槽、backend 包裝截前段），只由 `foldRegistry` 組起來，主入口只公開
// 設定與名字。
export type { SearchOverflowOptions, SearchResultLimits } from './search-overflow.js';
export {
  GLOB_MAX_RESULTS,
  GREP_MAX_LINE_BYTES,
  GREP_MAX_MATCHES,
  SEARCH_OVERFLOW_MIDDLEWARE_NAME,
} from './search-overflow.js';

export {
  continuationFooter,
  currentReadWindow,
  EMPTY_CONTENT_WARNING,
  noteReadWindow,
  READ_CONTINUATION_MIDDLEWARE_NAME,
  READ_LIMIT,
  READ_MAX_BYTES,
  READ_MAX_LINE_LENGTH,
  readLineTruncationSuffix,
} from './read-continuation.js';
export type { ReadExtent, ReadLimits, ReadWindowRequest } from './read-continuation.js';
// 檔案工具的組態（#1605，`tool-fs` 設定列）：形狀與開關換算；功能本體在 fold／agent-assembly。
export type { FileToolsOptions } from './fs-tools-options.js';
export { FILESYSTEM_TOOL_NAMES, filesystemToolWhitelist } from './fs-tools-options.js';
export { SEARCH_DESCRIPTIONS_MIDDLEWARE_NAME } from './search-descriptions.js';
export { filesystemToolDescriptions } from './fs-tool-descriptions.js';
export { ModifiedOrderCompositeBackend } from './modified-order-composite.js';
// 照位元組複製的兩半，穿過組好的 backend（#2289，`copy_file`）。
export { COPY_INTO, COPY_SOURCE, copyFileOf } from './backend-copy.js';
export type { CopyCapable, CopyIntoResult, CopyRequest, CopySource } from './backend-copy.js';
export type {
  DiffResultMeta,
  FileDiff,
  ReadResultMeta,
  SearchResultMeta,
} from './tool-result-meta.js';
export { concludeTurn, putToolResultMeta } from './tool-result-meta.js';
export type { MaxTokensCarrier } from './max-tokens.js';
export {
  createMaxTokensCarrier,
  createMaxTokensListener,
  createMaxTokensMiddleware,
  dropToolCalls,
  isMaxTokensFinish,
  MAX_TOKENS_MIDDLEWARE_NAME,
  MAX_TOKENS_TURN_END,
  SUBAGENT_MAX_TOKENS_REASON,
  subagentMaxTokensResult,
  turnReachedMaxTokens,
} from './max-tokens.js';

export {
  createInvalidToolArgsMiddleware,
  INVALID_ARGUMENTS_KEY,
  INVALID_ARGUMENTS_REFUSAL,
  INVALID_TOOL_ARGS_MIDDLEWARE_NAME,
  rawArgumentsOf,
  repairInvalidToolCalls,
} from './invalid-tool-args.js';

export type { ApprovalPolicy, FoldOptions, FoldedAgentParams } from './fold.js';
export {
  createBackgroundApprovalGate,
  createBackgroundApprovalPolicyPrompt,
  foldRegistry,
  ROOT_ONLY_NOTICE,
  rootOnlyRefusal,
  TOOL_ORDER_REST,
} from './fold.js';
export { createModelCallRecorder, MODEL_CALL_EVENTS_MIDDLEWARE_NAME } from './model-calls.js';
export {
  beginAttemptReport,
  beginPartialReply,
  lastModelCall,
  withModelCall,
} from './model-call-scope.js';
export type { AttemptUsage } from './model-call-scope.js';
export {
  createRequestSnapshotRecorder,
  extractRequest,
  REQUEST_SNAPSHOT_MIDDLEWARE_NAME,
} from './request-snapshot.js';
export type {
  ExtractedRequest,
  RequestConfig,
  RequestHeader,
  RequestSnapshotReason,
  RequestToolSchema,
} from './request-snapshot.js';
export { createModelCallIndexer, indexModelCalls, toolCallIds } from './model-call-index.js';
export type { ModelCallIndex, ModelCallIndexer, ModelCallRecord } from './model-call-index.js';
export { isModelCallFailure, markModelCallFailure } from './model-call-failure.js';
export {
  createEmptyResponseMiddleware,
  EMPTY_RESPONSE_CODE,
  EMPTY_RESPONSE_MIDDLEWARE_NAME,
  EmptyResponseError,
  isEmptyStopReply,
} from './empty-response.js';
export {
  createStreamRetryMiddleware,
  retryModelCall,
  noteStreamFailure,
  streamRetryDelayMs,
  DEFAULT_STREAM_RETRY_JITTER_RATIO,
  DEFAULT_STREAM_RETRYABLE_CODES,
  DEFAULT_STREAM_RETRY_MAX_DELAY_MS,
  streamFailureReporter,
  streamRetrySignalOf,
  STREAM_RETRY_MIDDLEWARE_NAME,
  STREAM_RETRY_SIGNAL,
} from './stream-retry.js';
export type {
  RetryRunContext,
  StreamFailure,
  StreamRetryOptions,
  StreamRetrySignal,
} from './stream-retry.js';
export {
  interruptedTurnClosers,
  readColdSession,
  resumeClosingInterruptedTurn,
  unansweredCallResults,
} from './interrupted-turn.js';
export type { ColdStoredSession, UnansweredCallResult } from './interrupted-turn.js';
export {
  createSubagentDelegationMiddleware,
  FOREGROUND_SUBAGENT_DELEGATION_CONTEXT,
  SUBAGENT_DELEGATION_CONTEXT,
  SUBAGENT_DELEGATION_MIDDLEWARE_NAME,
  subagentDelegationSection,
} from './subagent-delegation.js';
export type {
  MiddleSection,
  SectionAgent,
  SectionContext,
  SectionText,
} from './prompt-sections.js';
export {
  applySections,
  assertMiddleSection,
  createSectionSlotMiddleware,
  MIDDLE_SECTION_ORDERS,
  OBSERVATION_SECTION_MIDDLEWARE_NAME,
  PLUGIN_SECTION_ORDERS,
  PLUGIN_SECTIONS_MIDDLEWARE_NAME,
  PREPENDED_SECTIONS_MIDDLEWARE_NAME,
  renderMiddleSection,
  sectionContextOf,
  SECTION_SLOT_ORDERS,
  sectionsIn,
} from './prompt-sections.js';
export type { ToolFilter } from './subagent-tool-filter.js';
export {
  assertToolFilter,
  createSubagentToolFilterMiddleware,
  filteredToolRefusal,
  SUBAGENT_TOOL_FILTER_MIDDLEWARE_NAME,
  toolKept,
} from './subagent-tool-filter.js';
export type { ArchiveGate } from './archive-gate.js';
export {
  ARCHIVE_GATE_CONFIG_KEY,
  archiveGateOf,
  isTurnBlocked,
  TurnBlockedError,
} from './archive-gate.js';
export type { HumanInput } from './human-input.js';
export {
  HUMAN_INPUT_CONFIG_KEY,
  humanInputOf,
  humanInputUnavailable,
  HumanInputWithdrawn,
  NO_HUMAN_INPUT,
  isHumanInputWithdrawn,
} from './human-input.js';
export type { StepInbox } from './step-inbox.js';
export {
  createStepInboxMiddleware,
  STEP_INBOX_CONFIG_KEY,
  STEP_INBOX_MIDDLEWARE_NAME,
  stepInboxOf,
} from './step-inbox.js';
export { createTurnStoppingMiddleware, TURN_STOPPING_MIDDLEWARE_NAME } from './turn-stopping.js';
export {
  createPreStepAdapterMiddleware,
  PRE_STEP_ADAPTER_MIDDLEWARE_NAME,
} from './pre-step-adapter.js';
export {
  createToolNameRestoreMiddleware,
  TOOL_NAME_RESTORE_MIDDLEWARE_NAME,
  withToolNamesRestored,
} from './tool-name-restore.js';
export {
  createTurnCancelGuard,
  createTurnCancelModelSignal,
  INTERRUPTED_REPLY_MARKER,
  isTurnCancelled,
  TOOL_ABORTED_BEFORE_DISPATCH_REASON,
  TOOL_ABORTED_BEFORE_DISPATCH_TEXT,
  TOOL_ABORTED_REASON,
  TOOL_ABORTED_TEXT,
  TURN_CANCEL_CONFIG_KEY,
  TURN_CANCEL_MIDDLEWARE_NAME,
  TURN_CANCEL_MODEL_SIGNAL_MIDDLEWARE_NAME,
  TurnCancelledError,
  turnCancelSignalOf,
} from './turn-cancel.js';
export type { SessionStats, SessionStatsState } from './session-stats.js';
export { deriveSessionStats, sessionStatsUnit } from './session-stats.js';
export type {
  ProjectionFold,
  ProjectionFoldOptions,
  ProjectionSession,
  ProjectionUnit,
  ProjectionValue,
} from './projections.js';
export {
  childProjectionUnits,
  createProjectionFold,
  normalizeProjectionUnit,
  ProjectionDetailError,
  PROJECTION_KEY_PATTERN,
} from './projections.js';
export type { SubagentModelPin } from './model-selection.js';
export type { TokenUsageTotals } from './token-usage.js';
export { deriveTokenUsage, tokenUsageUnit } from './token-usage.js';
export {
  MODEL_SELECTION_MIDDLEWARE_NAME,
  MODEL_SELECTION_NOTICE_KIND,
  ModelSelectionController,
  createModelSwapMiddleware,
  createSubagentModelFollowMiddleware,
  SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME,
  modelSwitchNoticeText,
  pendingNotice,
  recordedRoute,
  recordedSelection,
  routedFromOf,
  summaryModelOf,
} from './model-selection.js';
export type { ModelSelectionOptions } from './model-selection.js';
export {
  modelNameOf,
  normalizeEffort,
  normalizeRoute,
  routeOfModel,
  sameModel,
  sameRoute,
  tagModelRoute,
  taggedRouteOf,
} from './model-route.js';
export type { ModelRoute } from './model-route.js';
export { STEP_NOTICE_MIDDLEWARE_NAME, createStepNoticeMiddleware } from './repeat-reminder.js';
export type { StepNoticeSource } from './repeat-reminder.js';
export { WINDOW_THRESHOLD_RATIO, effectiveTrigger, windowThreshold } from './summarization.js';
export type { ModelContextLimits } from './summarization.js';
export type { ModelUsage } from './model-usage.js';
export {
  createModelUsageRecorder,
  MODEL_USAGE_MIDDLEWARE_NAME,
  MODEL_USAGE_PLUGIN_NAME,
  modelUsagePlugin,
  promptTokensOf,
  readModelUsage,
} from './model-usage.js';
export type { CheckpointSessions } from './session-checkpoint-policy.js';
export {
  createSessionCheckpointMiddleware,
  SESSION_CHECKPOINT_MIDDLEWARE_NAME,
  SESSION_CHECKPOINT_PLUGIN_NAME,
  sessionCheckpointPlugin,
} from './session-checkpoint-policy.js';
export type { MessageSource } from './message-source.js';
export type { DelegationToolName, SubagentMentionRef } from './subagent-mention.js';
export type { PageContextRef } from './page-context.js';
export {
  isPageContextBlock,
  PAGE_CONTEXT_LABEL_MAX,
  PAGE_CONTEXT_WORDINGS,
  pageContextBlock,
  pageContextOfBlock,
  pageContextText,
} from './page-context.js';
export {
  isMentionHintBlock,
  mentionHintBlock,
  mentionHintText,
  mentionOfHintBlock,
} from './subagent-mention.js';
export {
  userContent,
  MESSAGE_SOURCE_KWARG,
  messageSourceOf,
  sourceKwargs,
  turnStartMessage,
  turnStartSource,
} from './message-source.js';
export type {
  RepeatReminderConfig,
  RepeatReminderMark,
  RepeatReminderSettings,
} from './repeat-reminder.js';
export {
  createRepeatReminder,
  DEFAULT_REPEAT_REMINDER,
  REPEAT_REMINDER_MARKER,
  REPEAT_REMINDER_MIDDLEWARE_NAME,
  REPEAT_REMINDER_PLUGIN_NAME,
  REPEAT_REMINDER_SERVICE,
  repeatCallKey,
  repeatReminderConfigSchema,
  repeatReminderPlugin,
  repeatReminderTracks,
  resolveRepeatReminderSettings,
} from './repeat-reminder.js';
export type {
  SummarizationArgTruncation,
  SummarizationConfig,
  SummarizationSettings,
  SummarizationThreshold,
} from './summarization.js';
export { applySummaryCutoff, summaryCutoffsOf } from './summary-cutoffs.js';
export type { SummaryCutoff, SummaryCutoffTable } from './summary-cutoffs.js';
export {
  createSummarizer,
  DEFAULT_SUMMARIZATION,
  isUnderCompactionPressure,
  resolveSummarizationSettings,
  RETAIN_FALLBACK_MESSAGES,
  RETAIN_RATIO,
  RETAIN_THRESHOLD_CAP_RATIO,
  retainedMessageCount,
  retainedTailCount,
  retainTokensFor,
  SUMMARIZATION_MIDDLEWARE_NAME,
  SUMMARIZATION_PLUGIN_NAME,
  SUMMARIZATION_SERVICE,
  SUMMARY_INSTRUCTION,
  SUMMARY_PROMPT,
  summarizationConfigSchema,
  summarizationPlugin,
} from './summarization.js';
export type { EstimatedRequest, RequestParts, TokenEstimate } from './token-estimate.js';
export {
  estimateAnchoredTokens,
  estimateMessageGroups,
  estimateMessageTokens,
  estimateRequestParts,
  estimateRequestTokens,
  estimateTextTokens,
  TokenAnchorBook,
} from './token-estimate.js';
export type {
  ToolResultPruneConfig,
  ToolResultPruneResult,
  ToolResultPrunerConfig,
} from './tool-result-pruner.js';
export {
  assertToolResultPruneConfig,
  codePointLength,
  DEFAULT_TOOL_RESULT_PRUNE,
  measureToolResultContent,
  pruneToolResultContent,
  pruneToolResults,
  TOOL_RESULT_PRUNE_MARKER,
  TOOL_RESULT_PRUNE_SERVICE,
  TOOL_RESULT_PRUNER_PLUGIN_NAME,
  toolResultPrunerConfigSchema,
  toolResultPrunerPlugin,
} from './tool-result-pruner.js';

export type {
  CurrentMessageFeedback,
  FeedbackCategory,
  FeedbackRecord,
  FeedbackRecordResult,
  FeedbackRejected,
  FeedbackService,
  FeedbackSuccess,
  MessageFeedbackDelete,
  MessageFeedbackDeleteRequest,
  MessageFeedbackDeleteResult,
  MessageFeedbackFailure,
  MessageFeedbackItem,
  LegacyTurnFeedbackItem,
  MessageFeedbackListResult,
  MessageFeedbackNoteBlank,
  MessageFeedbackNoteTooLarge,
  MessageFeedbackPut,
  MessageFeedbackPutRequest,
  MessageFeedbackPutResult,
  MessageFeedbackRating,
  MessageFeedbackTargetNotFound,
  MessageFeedbackVersionConflict,
} from './feedback.js';
export {
  currentMessageFeedback,
  FEEDBACK_CATEGORIES,
  FeedbackDurabilityUnavailableError,
  FeedbackLogCorruptionError,
  MESSAGE_FEEDBACK_SERVICE,
} from './feedback.js';
export { loggedMessageId } from './logged-message.js';

export type {
  LlmFailure,
  ModelCallOutcome,
  LogicalTurnStartEvent,
  ModelVisibleEventType,
  SessionEvent,
  SessionEventMap,
  SessionEventType,
  SessionAppendOptions,
  SessionLogListener,
  SessionLogOptions,
  SessionLogView,
  SessionTitleLlmMessage,
  SessionTitleModelIdentity,
  SessionTitleSource,
  TurnAbortCause,
  TurnEndReason,
  ApprovalOutcome,
  SessionReferenceSourceEntry,
  UserMessageSource,
} from './session-log.js';
export type {
  TurnCloserType,
  TurnFoldEvent,
  TurnFoldState,
  TurnTransition,
  TurnView,
  TurnViewOptions,
} from './turn-fold.js';
export {
  foldTurn,
  foldTurns,
  initialTurnFold,
  isTurnCloser,
  latestTurnView,
  startsLogicalTurn,
  startsSegment,
  TURN_CLOSER_TYPES,
  turnTransitions,
  turnView,
} from './turn-fold.js';
export { forkBoundaryOf } from './fork-boundary.js';
export {
  currentTurnStart,
  openTurnStart,
  hasUnansweredInterrupt,
  assertSessionEventEnvelope,
  boundContextSummary,
  buildForkSeed,
  CONTEXT_SUMMARY_MAX_CHARS,
  inheritedEventCount,
  isKnownSessionEventType,
  isLogicalTurnStart,
  isModelVisibleEvent,
  isUnreadableSessionEvent,
  materializeAppendBatch,
  MESSAGE_PROJECTION_EVENT_TYPES,
  MODEL_VISIBLE_EVENT_TYPES,
  SESSION_EVENT_DEPTH_EXCEEDED,
  SESSION_EVENT_MAX_DEPTH,
  SessionEventDepthError,
  SessionLog,
  SessionLogOffset,
  SessionSeq,
  shareStoredEvents,
  snapshotJsonValue,
  storedEventDepth,
  validateSessionEventData,
} from './session-log.js';

export type {
  SessionTelemetryRecord,
  SessionTelemetryRedactRule,
  SessionTelemetryService,
  SessionTelemetrySeverity,
  SessionTelemetrySharingStatus,
  SessionTelemetrySink,
} from './session-telemetry.js';
export {
  isFeedbackEvent,
  isMirroredEvent,
  SESSION_TELEMETRY_SERVICE,
} from './session-telemetry.js';

export type {
  SessionTelemetryCapture,
  SessionTelemetryCoordinatorOptions,
} from './session-telemetry-coordinator.js';
export { SessionTelemetryCoordinator } from './session-telemetry-coordinator.js';

export type {
  ReadonlyStoredSession,
  ResumedStoredSession,
  SessionStore,
  SessionHeaderBuildMetadata,
  SessionLocation,
  StoredSession,
  StoredSessionBuild,
  StoredSessionEmbedOrigin,
  StoredSessionHeader,
  StoredSessionOwner,
  StoredSessionPluginRow,
  StoredSessionListing,
  StoredSessionListOptions,
  StoredSessionReadOptions,
  StoredSessionSnapshot,
} from './session-store.js';
export {
  isSubagentSessionHeader,
  SESSION_LOG_FORMAT_VERSION,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionNotFoundError,
  SessionCorruptionError,
  SessionEventUnsupportedError,
  SessionFormatUnsupportedError,
  SessionLogTooLargeError,
} from './session-store.js';
export type {
  SessionFormatCatalog,
  SessionFormatEdge,
  SessionFormatEdgeKind,
  StoredFormatVersionClass,
} from './session-format.js';
export {
  RELEASED_SESSION_FORMAT_VERSIONS,
  SESSION_FORMAT_CATALOG,
  SESSION_FORMAT_EDGES,
  classifyStoredFormatVersion,
  createSessionFormatCatalog,
} from './session-format.js';
export type { LegacyTwoFileSessionFilenames } from './session-filename.js';
export {
  FIRST_GENERATION_FORMAT_VERSION,
  SESSION_LOCK_FILENAME,
  generationLogFilename,
  legacyTwoFileSessionFilenames,
  parseGenerationLogFilename,
  parseLegacyTwoFileHeaderFilename,
  sessionDirectoryName,
} from './session-filename.js';

export { errorChain } from './error-chain.js';
export { LLM_FAILURE_FALLBACK_MESSAGE, llmFailure, thrownMessage } from './llm-failure.js';
export type { LlmFailureFields } from './llm-failure.js';

export type {
  SessionPersistenceConfig,
  SessionPersistenceCoordinatorOptions,
} from './session-persistence.js';
export { checkpointSession } from './session-durability.js';
export {
  attachSessionPersistence,
  DEFAULT_PERSISTENCE_WINDOW_MS,
  MAX_PERSISTENCE_WINDOW_MS,
  SESSION_PERSISTENCE_PLUGIN_NAME,
  sessionPersistenceConfigSchema,
  sessionPersistencePlugin,
  SessionPersistenceCoordinator,
} from './session-persistence.js';

export type {
  InvariantCompanion,
  InvariantInstaller,
  InvariantRunnerOptions,
  InvariantSelection,
  InvariantSubject,
  InvariantTap,
} from './invariants.js';
export type { InvariantFailure } from './invariants.js';
export { assertInvariantSelection, createInvariantRunner, InvariantError } from './invariants.js';

export type {
  SessionRelationshipChecker,
  SessionRelationshipRule,
  SessionRelationshipViolation,
} from './session-relationships.js';
export { createSessionRelationshipChecker } from './session-relationships.js';

export type { SessionInstaller, SessionRunnerOptions, SessionSubject } from './sessions.js';
export { createSessionRunner } from './sessions.js';
export { compileSubagentGraph, mergeMiddlewareByName } from './subagent-graph.js';
export { subagentTurnLimitNote } from './subagent-turn-limit.js';
export {
  AGENT_STEP_LIMIT_CODE,
  createNativeAgent,
  NativeAgent,
  RUN_STOP_CONFIG_KEY,
} from './native-loop/agent.js';
export type { NativeAgentParams, NativeStateSnapshot, RunStopReason } from './native-loop/agent.js';
export { adaptLangGraph } from './langgraph-agent.js';
export type { LangGraphLike } from './langgraph-agent.js';
export { danglingLoggedCalls, danglingToolCalls } from './loop-agent.js';
export type {
  DanglingCall,
  InvokeConfig,
  LoopAgent,
  LoopDefaults,
  LoopDurability,
  LoopInput,
  RawProtocolEvent,
  RunProjections,
  StreamConfig,
  StreamEventsConfig,
  StreamEventsConfigurable,
  SubagentProjection,
  ThreadConfig,
  ToolCallProjection,
} from './loop-agent.js';
export { LLM_STREAM_CONFIG_KEY } from './native-loop/events.js';
export type {
  AgentStepPayload,
  ModelStreamAround,
  ModelStreamChunk,
  PreStepDecision,
  RequestErrorAction,
} from './native-loop/events.js';
export type { NativeProtocolEvent } from './native-loop/protocol.js';
export type { AgentLoopKind, AssembleAgentParams } from './agent-assembly.js';
export {
  AGENT_LOOP_KINDS,
  assembleAgent,
  mergeMiddlewareStack,
  subagentDefaultMiddleware,
} from './agent-assembly.js';
export {
  createPatchToolCallsMiddleware,
  PATCH_TOOL_CALLS_MIDDLEWARE_NAME,
  patchDanglingToolCalls,
  patchedToolCallText,
} from './patch-tool-calls.js';
export {
  compareHistoryWithLog,
  compareProjections,
  createHistoryFromLogMiddleware,
  createSentHistoryReader,
  createHistoryShadowMiddleware,
  createHistoryShadowTally,
  createUnsummarizedHistoryReader,
  createVisibleHistoryReader,
  eventsForModelCall,
  HISTORY_FROM_LOG_MIDDLEWARE_NAME,
  HISTORY_LOG_NO_FALLBACK,
  isHistoryFromLog,
  markHistoryFromLog,
  sentHistoryFromLog,
  HISTORY_SHADOW_KINDS,
  HISTORY_SHADOW_MIDDLEWARE_NAME,
  HISTORY_SOURCES,
  WIRE_EMPTY_TOOL_RESULT_TEXT,
  wireProjection,
} from './history-shadow.js';
export type {
  HistoryFromLogOptions,
  HistoryShadowKind,
  HistoryShadowOptions,
  HistoryShadowOutcome,
  HistoryShadowSink,
  HistoryShadowTally,
  HistorySource,
} from './history-shadow.js';
export type { SubagentGraphOptions, SubagentGraphParams } from './subagent-graph.js';
export type { SessionAddress } from './session-address.js';
export {
  BACKGROUND_RUN_PREFIX,
  BACKGROUND_SESSION_CONFIG_KEY,
  callThreadId,
  isBackgroundAddress,
  sessionAddressKey,
  spawnedSubagentRunId,
  toolCallSessionAddress,
} from './session-address.js';
export type {
  SessionEntry,
  SessionFlusher,
  SessionObserver,
  SessionRegistryOptions,
} from './session-registry.js';
export { SessionRegistry } from './session-registry.js';
export type { SessionResume } from './session-registry.js';
export type {
  SubagentDescriptorData,
  SubagentDescriptorFold,
  SubagentDescriptorInput,
} from './subagent-descriptor.js';
export {
  appendSubagentDescriptor,
  foldSubagentDescriptor,
  SUBAGENT_DESCRIPTOR_VERSION,
} from './subagent-descriptor.js';
export type { SubagentCatalogData, SubagentCatalogMode, SubagentLink } from './subagent-catalog.js';
export { appendSubagentCatalog, subagentLinkOf, subagentLinks } from './subagent-catalog.js';

// 配套入口（`./invariant`）刻意**不從主入口再匯出**：它只掛在 `@nexus/core/invariant` 這個子路徑上，
// import 主入口不會把它拖進來。與 dsh 的對照見 docs/interrupted-turn-and-invariant-vs-dsh.md 第四節。
export { noteSentRequest } from './last-sent-request.js';
export type { SentHistoryReader } from './summarization.js';
export {
  composeSummaryHead,
  HISTORY_READ_TOOL_NAME,
  HISTORY_SEARCH_TOOL_NAME,
  parseEntryDraft,
  parseSummaryHead,
  renderSummaryEntry,
  SUMMARY_ENTRY_INSTRUCTION,
  SUMMARY_ENTRY_LIMITS,
  SUMMARY_STATE_MAX_CHARS,
} from './summary-head.js';
export type { SummaryEntry, SummaryEntryDraft, SummaryHead } from './summary-head.js';
export {
  summaryBodyOf,
  summaryPointsToRecall,
  SummaryStateTooLongError,
} from './summarizer-engine.js';
export {
  HISTORY_READ_PAGE_CHARS,
  HISTORY_SEARCH_DEFAULT_LIMIT,
  HISTORY_SEARCH_MAX_LIMIT,
  historyRead,
  historySearch,
  recallHistory,
  tallySummaryEntries,
} from './history-recall.js';
export type {
  RecalledHistory,
  SummaryEntryTally,
  RecallResult,
  RecallSegment,
} from './history-recall.js';
