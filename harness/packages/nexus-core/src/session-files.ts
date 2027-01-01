/**
 * 讀寫會話檔要用到的那一部分，給不需要整個 core 的執行緒（統計表的 worker）。
 *
 * **每個 worker 各載一份模組**：整包 core 帶著 LangGraph，一個 worker 光載入就多約 170 MB、0.75 秒。這裡只匯出讀檔、驗證與折疊；
 * 加東西之前先看它會不會牽進 `langchain` 或 `@langchain/langgraph`。`session-files.test.ts` 守著。
 * 跟 `@nexus/core` 是同一份模組，錯誤類別互相認得。
 *
 * @module
 */

export { errorChain } from './error-chain.js';
export { currentMessageFeedback } from './feedback.js';
export { trackHostExitChild } from './host-exit-children.js';
export { readColdSession } from './interrupted-turn.js';
export { nexusContent } from './nexus-message.js';
export {
  FIRST_GENERATION_FORMAT_VERSION,
  SESSION_LOCK_FILENAME,
  generationLogFilename,
  legacyTwoFileSessionFilenames,
  parseGenerationLogFilename,
  parseLegacyTwoFileHeaderFilename,
  sessionDirectoryName,
} from './session-filename.js';
export { SESSION_FORMAT_CATALOG, classifyStoredFormatVersion } from './session-format.js';
export {
  assertSessionEventEnvelope,
  inheritedEventCount,
  isUnreadableSessionEvent,
  materializeAppendBatch,
  shareStoredEvents,
  snapshotJsonValue,
  validateSessionEventData,
} from './session-log.js';
export { createSessionRelationshipChecker } from './session-relationships.js';
export {
  SESSION_LOG_FORMAT_VERSION,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionCorruptionError,
  SessionEventUnsupportedError,
  SessionFormatUnsupportedError,
  SessionHandleClosedError,
  SessionLogTooLargeError,
  SessionNotFoundError,
  carriedEventsBeforeV58,
  isSubagentSessionHeader,
} from './session-store.js';
export {
  TURN_CLOSER_TYPES,
  foldTurn,
  initialTurnFold,
  startsLogicalTurn,
  startsSegment,
} from './turn-fold.js';
