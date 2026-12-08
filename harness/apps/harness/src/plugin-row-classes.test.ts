/**
 * 分類表的守衛。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins } from './plugin-config.js';
import {
  classOfRow,
  ROW_CLASSES,
  STARTUP_READERS,
  startupReadRowsOf,
} from './plugin-row-classes.js';
import { ROW_RULES } from './plugin-row-rules.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

/** 出貨清單（serve 載入的全部：`cordis.yml` 加 `cordis.serve.yml`）每一列的 id 與插件名。 */
async function shippedRows(): Promise<{ id: string; pluginName: string | undefined }[]> {
  const dir = temps.tempDir('nexus-row-classes-', { mode: 0o700 });
  const loaded = await loadDefaultPlugins({ serve: true, env: { [HARNESS_HOME_ENV]: dir } });
  const nameOf = new Map<string, string>();
  for (const entry of loaded.plugins) {
    const row = loaded.rows.get(entry);
    if (row !== undefined) nameOf.set(row.id, entry.plugin.name);
  }
  return loaded.ids.map((id) => ({ id, pluginName: nameOf.get(id) }));
}

describe('列的分類表', () => {
  it('起動期讀的每一顆都對得上出貨的一列，名字不重複', async () => {
    const rows = await shippedRows();
    const names = STARTUP_READERS.map((plugin) => plugin.name);
    expect(names).toHaveLength(28);
    expect(new Set(names).size).toBe(names.length);
    const shipped = new Set(rows.map((row) => row.pluginName));
    expect(names.filter((name) => !shipped.has(name))).toEqual([]);
  });

  it('serve-run.ts 起動期讀的設定列與插件列就是 `STARTUP_READERS` 那幾顆：多讀一顆而名單沒加，這裡是紅的', () => {
    const source = readFileSync(join(import.meta.dirname, 'serve-run.ts'), 'utf8');
    const read = new Set<string>();
    for (const match of source.matchAll(
      /startup(?:Setting|EntryMounted)\(plugins, (\w+)\)|startupRowConfig\(plugins, (\w+),/gu,
    )) {
      if (match[2] !== undefined) read.add(match[2]);
      if (match[1] !== undefined) read.add(match[1]);
    }
    // `process-model` 在任何組裝之前由啟動器讀（`process-launcher.ts` 的 `processModelSetting`）；per-thread 的前台另在
    // serve-run.ts 讀它的 `composition`。兩處都算同一顆，用 serve-run.ts 裡的識別字放進同一個集合。
    const launcher = readFileSync(join(import.meta.dirname, 'process-launcher.ts'), 'utf8');
    expect(launcher).toMatch(/processModelSetting\(entries\)/u);
    read.add('processModelPlugin');
    // 只比數量：識別字與插件名不是同一個字串。一顆不多一顆不少。
    expect(read.size).toBe(STARTUP_READERS.length);
  });

  it('mount-restart 的列一律寫了理由；目前這一類是空的', () => {
    const mountRestart = [...ROW_CLASSES.entries()].filter(
      ([, entry]) => entry.class === 'mount-restart',
    );
    for (const [id, entry] of mountRestart) {
      expect(entry.note, `${id} 歸 mount-restart 卻沒寫理由`).toBeTruthy();
    }
    // goal、sandbox-policy、workspace-changes 逐顆核過都是 next-thread（見 plugin-row-classes.ts 檔頭）。
    expect(mountRestart.map(([id]) => id)).toEqual([]);
  });

  it.each(['sandbox-policy', 'permission-presets'])(
    '%s 歸 next-thread，而且表上寫著有工作區時必須在（關掉之後新 thread 都建不起來）',
    (id) => {
      expect(ROW_CLASSES.get(id)?.class).toBe('next-thread');
      expect(ROW_RULES.find((rule) => rule.id === id)?.workspaceRequired).toBeTruthy();
    },
  );

  it('classOfRow：起動期名單優先；表上沒有的列（使用者 insert 進來的）當 next-thread', () => {
    expect(classOfRow('thread-title', 'thread-title')).toBe('startup-read');
    expect(classOfRow('todo', 'todo')).toBe('next-thread');
    expect(classOfRow('my-own-row', 'my-own-plugin')).toBe('next-thread');
    expect(classOfRow('my-own-row', undefined)).toBe('next-thread');
  });
});

describe('startupReadRowsOf：起動期讀的插件列', () => {
  const rule = (
    overrides: Partial<{
      id: string;
      pluginName: string;
      specifier: string;
      reload: 'startup-read' | 'next-thread';
    }>,
  ) => ({
    id: 'row-a',
    pluginName: 'plugin-a',
    specifier: '@nexus/plugin-a',
    reload: 'startup-read' as const,
    ...overrides,
  });

  it('起動期讀的插件列配了 Config：名字是 manifest id、Config 是配的那一份', () => {
    const Config = z.strictObject({});
    const rows = startupReadRowsOf([rule({})], new Map([['plugin-a', Config]]));
    expect(rows.map((row) => [row.name, row.Config])).toEqual([['plugin-a', Config]]);
  });

  it('起動期讀的插件列沒配 Config：拋，指名那一列', () => {
    expect(() => startupReadRowsOf([rule({})], new Map())).toThrow(/row-a 是起動期讀的插件列/u);
  });

  it('不是插件列、或不是起動期讀的：不收', () => {
    const rows = startupReadRowsOf(
      [rule({ specifier: './settings/a.js' }), rule({ reload: 'next-thread' })],
      new Map(),
    );
    expect(rows).toEqual([]);
  });
});
