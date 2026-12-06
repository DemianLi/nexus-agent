/**
 * `@nexus/core-settings`——`repeat-reminder`、`tool-result-pruner`、`summarization` 三顆設定插件要用的定義：設定 schema、
 * 正規化函式、服務名與值的型別。
 *
 * 實作留在 `@nexus/core`（`foldRegistry` 與測試也用它們），這裡只是插件能 import 的那一面：插件不准 import `@nexus/core`
 * （`@nexus/sdk/lint` 的 `no-restricted-imports`），只相依 SDK 與服務定義套件，同 `@nexus/feedback`。
 *
 * @module
 */

export {
  assertToolResultPruneConfig,
  REPEAT_REMINDER_SERVICE,
  repeatReminderConfigSchema,
  resolveRepeatReminderSettings,
  resolveSummarizationSettings,
  SUMMARIZATION_SERVICE,
  summarizationConfigSchema,
  TOOL_RESULT_PRUNE_SERVICE,
  toolResultPrunerConfigSchema,
} from '@nexus/core';
export type {
  RepeatReminderSettings,
  SummarizationSettings,
  ToolResultPruneConfig,
} from '@nexus/core';
