import * as core from '@nexus/core';
import { describe, expect, it } from 'vitest';

import * as settings from './index.js';

describe('@nexus/core-settings 只是 @nexus/core 那幾個設定出口的轉手', () => {
  it('每個出口都是 @nexus/core 的同一個值（不是複本）', () => {
    expect(Object.keys(settings).sort()).toEqual([
      'REPEAT_REMINDER_SERVICE',
      'SUMMARIZATION_SERVICE',
      'TOOL_RESULT_PRUNE_SERVICE',
      'assertToolResultPruneConfig',
      'repeatReminderConfigSchema',
      'resolveRepeatReminderSettings',
      'resolveSummarizationSettings',
      'summarizationConfigSchema',
      'toolResultPrunerConfigSchema',
    ]);
    for (const [name, value] of Object.entries(settings)) {
      expect(value, name).toBe((core as Record<string, unknown>)[name]);
    }
  });

  it('三個服務名是宿主取的服務的名字', () => {
    expect(settings.REPEAT_REMINDER_SERVICE).toBe('repeatReminder');
    expect(settings.SUMMARIZATION_SERVICE).toBe('summarization');
    expect(settings.TOOL_RESULT_PRUNE_SERVICE).toBe('toolResultPruning');
  });

  it('三個設定 schema 不寫東西就補出廠值、未知欄位拒收', () => {
    expect(settings.repeatReminderConfigSchema.parse({}).thresholds).toEqual([3, 5, 8]);
    expect(settings.toolResultPrunerConfigSchema.parse({}).thresholdChars).toBe(8192);
    expect(settings.summarizationConfigSchema.parse({}).trigger.length).toBeGreaterThan(0);
    expect(() => settings.repeatReminderConfigSchema.parse({ nope: 1 })).toThrow(/nope/);
    expect(() => settings.toolResultPrunerConfigSchema.parse({ nope: 1 })).toThrow(/nope/);
    expect(() => settings.summarizationConfigSchema.parse({ nope: 1 })).toThrow(/nope/);
  });
});
