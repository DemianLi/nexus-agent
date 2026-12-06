/**
 * 啟動時確保變更紀錄在（`prepareJournal`），以及紀錄檔與 home 底下殘留的 `cordis.patch.yml` 的關係。
 */

import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins, PluginConfigError, prepareJournal } from './plugin-config.js';
import { journalPathOf, writeJournalText } from './plugin-journal.fixture.js';

const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) {
    if (existsSync(dir)) chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

function home(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-journal-prepare-'));
  chmodSync(dir, 0o700);
  temporary.push(dir);
  return { dir, env: { [HARNESS_HOME_ENV]: dir } };
}

describe('prepareJournal', () => {
  it('紀錄檔不在：建一個空的當界線，第二次看到 present', async () => {
    const { dir, env } = home();
    expect(await prepareJournal({ env })).toMatchObject({ status: 'created' });
    expect(statSync(journalPathOf(dir)).size).toBe(0);
    expect(await prepareJournal({ env })).toMatchObject({ status: 'present' });
  });

  it('createWhenAbsent: false（一次性 CLI）：什麼都不寫，連 home 目錄都不建', async () => {
    const { dir } = home();
    const missing = join(dir, 'not-yet');
    const absent = await prepareJournal({
      env: { [HARNESS_HOME_ENV]: missing },
      createWhenAbsent: false,
    });
    expect(absent.status).toBe('absent');
    expect(existsSync(missing)).toBe(false);
  });

  it('六個同時進來：只有一個建，其餘看到 present', async () => {
    const { env } = home();
    const results = await Promise.all(Array.from({ length: 6 }, () => prepareJournal({ env })));
    expect(results.filter((entry) => entry.status === 'created')).toHaveLength(1);
    expect(results.filter((entry) => entry.status === 'present')).toHaveLength(5);
  });
});

describe('紀錄檔與 home 底下的 cordis.patch.yml', () => {
  it('home 裡有 cordis.patch.yml：不讀、不警告、不動它，清單照出貨設定', async () => {
    const { dir, env } = home();
    const stray = join(dir, 'cordis.patch.yml');
    writeFileSync(stray, '- id: todo\n  disabled: true\n');
    chmodSync(stray, 0o600);
    const warnings: string[] = [];
    expect(await prepareJournal({ env })).toMatchObject({ status: 'created' });
    const loaded = await loadDefaultPlugins({ env, warn: (message) => warnings.push(message) });
    expect(loaded.entries.find((entry) => entry.id === 'todo')?.disabled).not.toBe(true);
    expect(warnings).toEqual([]);
    expect(loaded.layers.journal).toEqual({
      path: journalPathOf(dir),
      exists: true,
      records: 0,
      lastSeq: null,
    });
    expect(existsSync(stray)).toBe(true);
  });

  it('紀錄裡的 patch 帶 name: ""：讀端拋、指名那一列（空字串不是「沒寫斷言」）', async () => {
    const { dir, env } = home();
    const line = JSON.stringify({
      v: 1,
      seq: 1,
      at: '2026-10-13T00:00:00.000Z',
      actor: { kind: 'migration', source: join(dir, 'cordis.patch.yml'), sha256: 'a'.repeat(64) },
      op: 'patch',
      patch: { id: 'todo', name: '', disabled: true },
    });
    writeJournalText(dir, `${line}\n`);
    await expect(loadDefaultPlugins({ env })).rejects.toBeInstanceOf(PluginConfigError);
  });

  it('紀錄檔被別人動得了：讀端拒絕', async () => {
    const { dir, env } = home();
    await prepareJournal({ env });
    chmodSync(journalPathOf(dir), 0o666);
    await expect(loadDefaultPlugins({ env })).rejects.toThrow(/變更紀錄.*群組或其他人可寫/u);
  });
});
