/**
 * 測試用的舊形式設定條目（`NexusPlugin`）：五顆 `@nexus/core/*` 列已搬到 `@nexus/plugin-*`（v2），`foldRegistry` 的測試
 * 要的是「服務有沒有被提供、`disabledEntries` 有沒有這個名字」，不經載入器，所以用這幾個最小的條目直接 `loadPlugins`。
 * 它們提供的服務值與 `@nexus/plugin-*` 的 `apply` 一樣（同一組 schema 與 resolve 函式）。
 *
 * @module
 */

import { MODEL_USAGE_PLUGIN_NAME } from './model-usage.js';
import { OBSERVATION_POLICY_PLUGIN_NAME } from './observation.js';
import type { NexusPlugin } from './plugin.js';
import type { PluginRegistry } from './registry.js';
import {
  REPEAT_REMINDER_PLUGIN_NAME,
  REPEAT_REMINDER_SERVICE,
  repeatReminderConfigSchema,
  resolveRepeatReminderSettings,
} from './repeat-reminder.js';
import type { RepeatReminderConfig } from './repeat-reminder.js';
import {
  resolveSummarizationSettings,
  SUMMARIZATION_PLUGIN_NAME,
  SUMMARIZATION_SERVICE,
  summarizationConfigSchema,
} from './summarization.js';
import type { SummarizationConfig } from './summarization.js';
import {
  assertToolResultPruneConfig,
  TOOL_RESULT_PRUNE_SERVICE,
  TOOL_RESULT_PRUNER_PLUGIN_NAME,
  toolResultPrunerConfigSchema,
} from './tool-result-pruner.js';
import type { ToolResultPrunerConfig } from './tool-result-pruner.js';

export const repeatReminderPlugin: NexusPlugin<RepeatReminderConfig> = {
  name: REPEAT_REMINDER_PLUGIN_NAME,
  Config: repeatReminderConfigSchema,
  apply(registry: PluginRegistry, config: RepeatReminderConfig) {
    registry.services.provide(REPEAT_REMINDER_SERVICE, resolveRepeatReminderSettings(config));
  },
};

export const toolResultPrunerPlugin: NexusPlugin<ToolResultPrunerConfig> = {
  name: TOOL_RESULT_PRUNER_PLUGIN_NAME,
  Config: toolResultPrunerConfigSchema,
  apply(registry: PluginRegistry, config: ToolResultPrunerConfig) {
    registry.services.provide(TOOL_RESULT_PRUNE_SERVICE, assertToolResultPruneConfig(config));
  },
};

export const summarizationPlugin: NexusPlugin<SummarizationConfig> = {
  name: SUMMARIZATION_PLUGIN_NAME,
  Config: summarizationConfigSchema,
  apply(registry: PluginRegistry, config: SummarizationConfig) {
    registry.services.provide(SUMMARIZATION_SERVICE, resolveSummarizationSettings(config));
  },
};

export const observationPolicyPlugin: NexusPlugin = {
  name: OBSERVATION_POLICY_PLUGIN_NAME,
  apply() {},
};

export const modelUsagePlugin: NexusPlugin = {
  name: MODEL_USAGE_PLUGIN_NAME,
  apply() {},
};
