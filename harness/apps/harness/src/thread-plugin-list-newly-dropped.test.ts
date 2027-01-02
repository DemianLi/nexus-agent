/**
 * 「新掉」照字面算：
 * 上一次組裝或重讀還掛著、這一次掉了；起點是啟動那一份的結果。
 *
 * 這一檔量 `createThreadPluginList` 的記憶本身（不經 serve）：`noteDropped` 與 `noteAssemblyFailure`
 * 回傳的新掉的列 id、重讀交給記錄器的 `newlyDropped`。端到端的版本在 `per-thread.integration.serve-plugin-failed-record.test.ts`。
 */

import { chmodSync } from 'node:fs';

import type { PluginEntry } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { appendRaw } from './plugin-journal.fixture.js';
import type { FailedRow } from './plugin-failure-recorder.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { createThreadPluginList } from './thread-plugin-list.js';
import type { ThreadPluginList } from './thread-plugin-list.js';

const { tempDir } = useTempDirs();
async function reader() {
  const dir = tempDir('nexus-newly-dropped-');
  chmodSync(dir, 0o700);
  const env = { [HARNESS_HOME_ENV]: dir };
  const startup = await loadDefaultPlugins({ serve: true, env, warn: () => {} });
  const noted: { rows: readonly FailedRow[]; at: string }[] = [];
  const reading = createThreadPluginList({
    load: (warn) => loadDefaultPlugins({ serve: true, env, warn }),
    startup,
    trialDropped: [],
    audit: { live: false },
    startupRead: [],
    log: () => {},
    recorder: {
      note: (rows, at) => void noted.push({ rows, at }),
      flush: () => Promise.resolve(),
    },
  });
  return { reading, noted, dir };
}

/** 清單上某一列的條目與它的 `AssemblyDrop` 形狀。 */
function dropOf(list: ThreadPluginList, id: string, stage: 'requires' | 'apply' = 'requires') {
  const entry = list.plugins.find((candidate) => list.loaded.rows.get(candidate)?.id === id);
  if (entry === undefined) throw new Error(`清單上沒有 ${id}`);
  return { entry: entry as PluginEntry, drop: { stage, message: '掉了', origin: { id } } };
}

describe('noteDropped 回的「新掉」', () => {
  it('啟動時掛著的列：第一次掉是新掉；再掉不是；掛回來之後再掉又是新掉', async () => {
    const { reading } = await reader();
    const list = await reading.read();
    const drop = dropOf(list, 'todo');

    // 第一次：啟動那一份它是掛著的。
    expect([...reading.noteDropped(list, [drop])]).toEqual(['todo']);
    // 同一條路再掉一次（重試照舊）：上一次就已經掉了。
    expect([...reading.noteDropped(list, [drop])]).toEqual([]);
    // 一次沒掉它的組裝：清單上沒停用、也不在 dropped 裡，就是掛上了。
    expect([...reading.noteDropped(list, [])]).toEqual([]);
    // 掛回來之後再掉：又是新掉。
    expect([...reading.noteDropped(list, [drop])]).toEqual(['todo']);
  });

  it('沒資料的列（清單上沒見過的 id）不算新掉：不套新規則', async () => {
    const { reading } = await reader();
    const list = await reading.read();
    const entry = dropOf(list, 'todo').entry;
    const stranger = {
      entry,
      drop: { stage: 'requires' as const, message: 'x', origin: { id: 'never-seen' } },
    };
    expect([...reading.noteDropped(list, [stranger])]).toEqual([]);
  });

  it('組裝失敗那一支（拋錯前先記）用同一套判斷，而且之後的 noteDropped 接著它', async () => {
    const { reading } = await reader();
    const list = await reading.read();
    const drop = dropOf(list, 'todo');
    const failed = [
      { id: 'todo', module: '@nexus/plugin-todo', stage: 'apply', message: 'x' },
    ] as const;
    expect([...(await reading.noteAssemblyFailure(list, failed))]).toEqual(['todo']);
    expect([...(await reading.noteAssemblyFailure(list, failed))]).toEqual([]);
    // 失敗那一次沒走完組裝，其餘的列掛沒掛上不知道，不會因此把 todo 記成掛上。
    expect([...reading.noteDropped(list, [drop])]).toEqual([]);
  });
});

describe('重讀交給記錄器的 newlyDropped', () => {
  it('讀清單時新掉（設定驗不過）：第一次是新掉，之後同一個掉法不再是新掉', async () => {
    const { reading, noted, dir } = await reader();
    await reading.read();
    expect(noted.flatMap((entry) => entry.rows)).toEqual([]);

    await appendRaw(dir, {
      op: 'config-set',
      id: 'todo',
      name: '@nexus/plugin-todo',
      before: null,
      after: { allowParallelInProgress: '不是布林' },
    });
    await reading.read();
    const first = noted.at(-1)?.rows.find((row) => row.id === 'todo');
    expect(first).toMatchObject({ stage: 'config', newlyDropped: true });

    await reading.read();
    const second = noted.at(-1)?.rows.find((row) => row.id === 'todo');
    expect(second).toMatchObject({ stage: 'config', newlyDropped: false });
  });
});

describe('讀清單時掉了的列在日誌講幾次', () => {
  type Drop = readonly [stage: 'apply' | 'requires', message: string];
  const missing: Drop = ['requires', '缺服務 甲'];
  const bad: Drop = ['apply', '提供者給的是壞的'];

  /**
   * 照順序讀清單，每次 `todo` 掉成 `drops` 裡那樣（`undefined` 是這次沒掉），回每次講了哪幾句。
   * `elsewhere` 說第幾次改走 `bindElsewhere`（前台綁對話行程時讀磁碟那一條）。
   */
  async function lines(
    drops: readonly (Drop | undefined)[],
    options: {
      readonly atStartup?: Drop;
      readonly elsewhere?: (index: number) => boolean;
    } = {},
  ): Promise<string[][]> {
    const dir = tempDir('nexus-told-drops-');
    chmodSync(dir, 0o700);
    const env = { [HARNESS_HOME_ENV]: dir };
    const loaded = await loadDefaultPlugins({ serve: true, env, warn: () => {} });
    const dropping = (drop: Drop | undefined) => ({
      ...loaded,
      dropped:
        drop === undefined
          ? []
          : [{ id: 'todo', module: '@nexus/plugin-todo', stage: drop[0], message: drop[1] }],
    });
    const left = [...drops];
    const said: string[] = [];
    const reading = createThreadPluginList({
      load: () => Promise.resolve(dropping(left.shift())),
      startup: dropping(options.atStartup),
      trialDropped: [],
      audit: { live: false },
      startupRead: [],
      log: (line) => void said.push(line),
      publishSnapshot: () => undefined,
    });
    const told: string[][] = [];
    for (const index of drops.keys()) {
      said.length = 0;
      if (options.elsewhere?.(index) === true) await reading.bindElsewhere(String(index), []);
      else await reading.read();
      told.push(said.filter((line) => line.includes('這一列沒掛上')));
    }
    return told;
  }
  const counts = async (...args: Parameters<typeof lines>) =>
    (await lines(...args)).map((said) => said.length);

  it('先是掛失敗、之後變成缺服務：再講一次、指名缺的服務；同一個原因不重講，缺的換了再講', async () => {
    const told = await lines([
      bad,
      ['apply', '同一份宣告換了個說法'],
      missing,
      missing,
      ['requires', '缺服務 乙'],
    ]);
    expect(told.map((said) => said.length)).toEqual([1, 0, 1, 0, 1]);
    expect(told[0]![0]).toContain('直到它的設定改了');
    expect(told[2]![0]).toContain('直到它或它依賴的列改了');
    expect(told[2]![0]).toContain('缺服務 甲');
    expect(told[4]![0]).toContain('缺服務 乙');
  });

  it('中間恢復過，或換過原因，同一個原因再出現要再講', async () => {
    expect(await counts([missing, undefined, bad, missing])).toEqual([1, 0, 1, 1]);
    expect(await counts([missing, undefined, missing, missing])).toEqual([1, 0, 1, 0]);
    expect(await counts([missing, bad, missing, bad, bad])).toEqual([1, 1, 1, 1, 0]);
  });

  it('啟動時就掉的列，第一條對話不重講；原因換了才講', async () => {
    const drops = [missing, missing, ['requires', '缺服務 乙']] as const;
    expect(await counts(drops, { atStartup: missing })).toEqual([0, 0, 1]);
  });

  it('讀清單與前台綁對話交錯：同一個原因只講一次，任一條看到恢復都算恢復', async () => {
    const drops = [missing, missing, missing, undefined, missing];
    for (const odd of [0, 1]) {
      const elsewhere = (index: number) => index % 2 === odd;
      expect(await counts(drops, { elsewhere })).toEqual([1, 0, 0, 0, 1]);
    }
  });
});

describe('knownRows（前台認對話行程回報的列）', () => {
  it('列出清單上每一列的 id 與模組名；沒見過的 id 不在裡面', async () => {
    const { reading } = await reader();
    const list = await reading.read();
    const known = await reading.knownRows();
    const todo = list.loaded.rows.get(dropOf(list, 'todo').entry);
    expect(known.get('todo')).toBe(todo?.module);
    expect(known.has('never-seen')).toBe(false);
  });
});
