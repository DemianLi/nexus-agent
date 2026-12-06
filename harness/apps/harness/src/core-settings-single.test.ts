/**
 * #3415：五列 `@nexus/plugin-*` 在單機模式（單一行程的樹）下，`--patch` 的 `config` 與 `disabled` 照舊起作用：
 * 設定走「插件提供、宿主取」的服務進 `registry.services`，停用的列進 `registry.disabledEntries`（鍵是 manifest.id，沒變）。
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  loadPlugins,
  REPEAT_REMINDER_SERVICE,
  SUMMARIZATION_SERVICE,
  TOOL_RESULT_PRUNE_SERVICE,
} from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { loadPluginConfig } from './plugin-config.js';

const ROWS = [
  'repeat-reminder',
  'tool-result-pruner',
  'summarization',
  'observation-policy',
  'model-usage',
] as const;

async function load(patch: string) {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-single-settings-'));
  try {
    const file = join(dir, 'row.patch.yml');
    await writeFile(file, patch);
    const { plugins, dropped } = await loadPluginConfig({ overlays: [file] });
    expect(dropped).toEqual([]);
    return await loadPlugins(plugins.filter((entry) => ROWS.some((row) => entry.id === row)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('單機模式：五列 plugin 的 patch 與 disabled（#3415）', () => {
  it('config：三顆有設定的列，patch 寫的值到得了 registry.services', async () => {
    const { registry, dispose } = await load(
      [
        '- id: repeat-reminder',
        '  config:',
        '    thresholds: [2]',
        '- id: tool-result-pruner',
        '  config:',
        '    thresholdChars: 40000',
        '- id: summarization',
        '  config:',
        '    trigger: [{ type: messages, value: 7 }]',
        '    retainTokens: 5',
      ].join('\n'),
    );
    try {
      expect(registry.services.get(REPEAT_REMINDER_SERVICE)).toMatchObject({ thresholds: [2] });
      expect(registry.services.get(TOOL_RESULT_PRUNE_SERVICE)).toMatchObject({
        thresholdChars: 40000,
      });
      expect(registry.services.get(SUMMARIZATION_SERVICE)).toMatchObject({
        trigger: [{ type: 'messages', value: 7 }],
        retainTokens: 5,
      });
    } finally {
      await dispose();
    }
  });

  it('disabled：五列各自停用，registry.disabledEntries 照舊以列 id 為鍵', async () => {
    const { registry, dispose } = await load(
      ROWS.map((row) => `- id: ${row}\n  disabled: true`).join('\n'),
    );
    try {
      for (const row of ROWS) expect(registry.disabledEntries.has(row)).toBe(true);
      expect(registry.services.get(REPEAT_REMINDER_SERVICE)).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it('沒有 patch：五列都不在 disabledEntries 裡', async () => {
    const { registry, dispose } = await load('[]');
    try {
      for (const row of ROWS) expect(registry.disabledEntries.has(row)).toBe(false);
      expect(registry.services.get(REPEAT_REMINDER_SERVICE)).toBeDefined();
    } finally {
      await dispose();
    }
  });
});
