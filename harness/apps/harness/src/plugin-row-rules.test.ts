import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { STARTUP_READ_PLUGINS } from './plugin-row-classes.js';
import { ROW_RULES } from './plugin-row-rules.js';

const temporary: string[] = [];

afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface ShippedRow {
  readonly id: string;
  readonly specifier: string;
  readonly pluginName: string | undefined;
}

async function shippedRows(): Promise<ShippedRow[]> {
  const specifiers = new Map<string, string>();
  for (const file of ['cordis.yml', 'cordis.serve.yml']) {
    const rows = parseYaml(readFileSync(join(import.meta.dirname, '..', file), 'utf8')) as {
      id: string;
      name: string;
    }[];
    for (const row of rows) specifiers.set(row.id, row.name);
  }
  const dir = mkdtempSync(join(tmpdir(), 'nexus-row-rules-'));
  temporary.push(dir);
  chmodSync(dir, 0o700);
  const loaded = await loadDefaultPlugins({ serve: true, env: { [HARNESS_HOME_ENV]: dir } });
  const nameOf = new Map<string, string>();
  for (const entry of loaded.plugins) {
    const row = loaded.rows.get(entry);
    if (row !== undefined) nameOf.set(row.id, entry.plugin.name);
  }
  return loaded.ids.map((id) => ({
    id,
    specifier: specifiers.get(id) ?? '',
    pluginName: nameOf.get(id),
  }));
}

describe('規則表', () => {
  it('表的鍵等於出貨的列，每一筆的 id、specifier、插件名跟出貨清單一致', async () => {
    const rows = await shippedRows();
    expect(rows.length).toBeGreaterThan(40);
    const ruleIds = ROW_RULES.map((rule) => rule.id);
    expect(new Set(ruleIds).size, '表上有重複的列 id').toBe(ruleIds.length);
    expect(
      rows.filter((row) => !ruleIds.includes(row.id)).map((row) => row.id),
      '清單上這幾列表上沒有：到 plugin-row-rules.ts 補一筆',
    ).toEqual([]);
    expect(
      ruleIds.filter((id) => !rows.some((row) => row.id === id)),
      '表上這幾筆清單上已經沒有：刪掉',
    ).toEqual([]);
    expect(
      ROW_RULES.map(({ id, specifier, pluginName }) => ({ id, specifier, pluginName })).sort(
        (left, right) => left.id.localeCompare(right.id),
      ),
    ).toEqual(
      rows
        .map((row) => ({ id: row.id, specifier: row.specifier, pluginName: row.pluginName }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    );
  });

  it('STARTUP_READ_PLUGINS 的插件名等於表上 startup-read 的列的插件名', () => {
    expect(STARTUP_READ_PLUGINS.map((plugin) => plugin.name).sort()).toEqual(
      ROW_RULES.filter((rule) => rule.reload === 'startup-read')
        .map((rule) => rule.pluginName)
        .sort(),
    );
  });

  it('表那個檔不匯入任何模組：純資料，plugin-config.ts 才能讀它而不成環', () => {
    const source = readFileSync(join(import.meta.dirname, 'plugin-row-rules.ts'), 'utf8');
    expect(source).not.toMatch(/^\s*(?:import|export)\s[^;]*\sfrom\s/mu);
    expect(source).not.toMatch(/^\s*import\s*['"(]/mu);
    expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/u);
  });
});
