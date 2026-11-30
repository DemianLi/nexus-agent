/**
 * 分類表的守衛（[#1406](https://github.com/DemianLi/nexus-agent/issues/1406)）。
 */

import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { classOfRow, ROW_CLASSES, STARTUP_READ_PLUGINS } from './plugin-row-classes.js';
import { ROW_RULES } from './plugin-row-rules.js';

const temporary: string[] = [];

afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** 出貨清單（serve 載入的全部：`cordis.yml` 加 `cordis.serve.yml`）每一列的 id 與插件名。 */
async function shippedRows(): Promise<{ id: string; pluginName: string | undefined }[]> {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-row-classes-'));
  temporary.push(dir);
  chmodSync(dir, 0o700);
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
    const names = STARTUP_READ_PLUGINS.map((plugin) => plugin.name);
    expect(names).toHaveLength(26);
    expect(new Set(names).size).toBe(names.length);
    const shipped = new Set(rows.map((row) => row.pluginName));
    expect(names.filter((name) => !shipped.has(name))).toEqual([]);
  });

  it('serve-run.ts 起動期讀的設定列就是 `STARTUP_READ_PLUGINS` 那幾顆：多讀一顆而名單沒加，這裡是紅的', () => {
    const source = readFileSync(join(import.meta.dirname, 'serve-run.ts'), 'utf8');
    const read = new Set<string>();
    for (const match of source.matchAll(/startup(?:Setting|EntryMounted)\(plugins, (\w+)\)/gu)) {
      if (match[1] !== undefined) read.add(match[1]);
    }
    // `process-model` 在任何組裝之前由啟動器讀（`process-launcher.ts` 的 `processModelSetting`），不經 serve-run.ts。
    const launcher = readFileSync(join(import.meta.dirname, 'process-launcher.ts'), 'utf8');
    expect(launcher).toMatch(/processModelSetting\(entries\)/u);
    // 只比數量：識別字與插件名不是同一個字串。一顆不多一顆不少。
    expect(read.size + 1).toBe(STARTUP_READ_PLUGINS.length);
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
