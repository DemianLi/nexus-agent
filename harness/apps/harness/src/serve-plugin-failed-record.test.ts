/**
 * serve 把掛不上的列記進變更紀錄，行程內的單一 server 才成立的兩條。其餘在
 * `per-thread.integration.serve-plugin-failed-record.test.ts`；出貨的行程模式差在：
 *
 * - 改了又改回：修好設定之後開的第一條 thread 用的是改之前就起好的對話行程，它把起動試組那一次補報給前台，前台歸因到剛修好的那一筆，
 *   多出一筆 `failed`。
 * - 紀錄逐位元組不變：關機時前台會印一行跟對話行程斷線的 `[變更紀錄]`；那條在兩邊都跑，只有「整份日誌沒有這個前綴」留在這裡。
 *
 * 量具是一顆插進清單的假插件，`apply` 裡設定沒有 `ok: true` 就拋；它在紀錄裡有一筆遷移來的 `insert`。
 */

import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { changePlugin } from './plugin-change.js';
import { composeEntries, defaultSources } from './plugin-config.js';
import type { PluginChange } from './plugin-change.js';
import { appendRaw, journalPathOf, seedHomePatch } from './plugin-journal.fixture.js';
import { readJournal } from './plugin-journal.js';
import type { JournalBody, JournalRecord } from './plugin-journal.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { sayOrError as say } from './serve-under-test.fixture.js';

const { tempDir } = useTempDirs();
let running: RunningServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

interface Home {
  readonly env: NodeJS.ProcessEnv;
  readonly dir: string;
  seed(body: string): void;
  change(change: PluginChange): Promise<number | undefined>;
  raw(body: JournalBody): Promise<JournalRecord>;
}

function home(failUnlessOk = true): Home {
  const dir = tempDir('nexus-serve-failed-');
  chmodSync(dir, 0o700);
  const module = join(dir, 'probe.ts');
  writeFileSync(
    module,
    [
      'export default {',
      "  name: 'probe',",
      '  apply(_registry, config) {',
      `    if (${String(failUnlessOk)} && config?.ok !== true) throw new Error('故意在 apply 裡壞掉');`,
      '  },',
      '};',
      '',
    ].join('\n'),
  );
  chmodSync(module, 0o600);
  const env = { [HARNESS_HOME_ENV]: dir };
  return {
    env,
    dir,
    seed: (body) => seedHomePatch(dir, body),
    change: async (change) => (await changePlugin(change, { env })).record?.seq,
    raw: (body) => appendRaw(dir, body),
  };
}

/**
 * 繞過寫入口，直接在紀錄裡追加一筆改 probe 設定的 `config-set`。寫入口會試掛、拒收讓 probe 在 `apply` 掉的修改；
 * 這裡量的是寫入口看不到的那一類（例如只在 serve 環境裡掉的列）到了 serve 怎麼處置，所以不經過它。
 */
async function setProbe(
  h: Home,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Promise<number> {
  // 名字照寫入口記的：疊完的那一列的 `name`（相對路徑已解成絕對的）。
  const name = composeEntries(defaultSources({ serve: true, env: h.env })).find(
    (entry) => entry.id === 'probe',
  )?.name;
  if (name === undefined) throw new Error('清單上沒有 probe');
  return (await h.raw({ op: 'config-set', id: 'probe', name, before, after })).seq;
}

function probeRow(ok: boolean): string {
  return `- insert:\n    - id: probe\n      name: './probe.ts'\n      config:\n        ok: ${String(ok)}\n`;
}

async function start(
  env: NodeJS.ProcessEnv,
  lines: string[],
  extra: string[] = [],
): Promise<RunningServe> {
  const server = (await runServe({
    argv: ['--port', '0', ...extra],
    log: (line) => lines.push(line),
    env,
  })) as RunningServe;
  running = server;
  return server;
}

type Failed = Extract<JournalRecord, { op: 'failed' }>;

function failedOf(dir: string): Failed[] {
  return (readJournal(journalPathOf(dir))?.records ?? []).filter(
    (entry): entry is Failed => entry.op === 'failed',
  );
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等不到：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('紀錄裡改的設定讓那一列 apply 掛不上（驗收 C、D）', () => {
  it('改了又改回啟動那一份的宣告（不重試、也不會再掉）：那一次的 failed 照樣記，指向新的 seq', async () => {
    const h = home();
    h.seed(probeRow(false));
    const lines: string[] = [];
    const server = await start(h.env, lines);
    // 啟動試組掉了：紀錄裡有一筆遷移來的 insert（seq 1）指到它。
    await waitFor(() => failedOf(h.dir).length === 1, '啟動試組的 failed');
    expect(failedOf(h.dir)[0]).toMatchObject({ id: 'probe', triggerSeq: 1, stage: 'apply' });

    expect(await h.change({ op: 'config-set', id: 'probe', config: { ok: true } })).toBe(3);
    expect(await say(server, 'fixed')).toBeUndefined();
    // 改回去：疊出來的宣告跟啟動那一份一樣，讀清單的記憶把它標成已知掉了、不重試。
    expect(await setProbe(h, { ok: true }, { ok: false })).toBe(4);
    expect(await say(server, 'reverted')).toBeUndefined();
    await waitFor(() => failedOf(h.dir).length === 2, '改回去之後的 failed');
    expect(failedOf(h.dir)[1]).toMatchObject({ id: 'probe', triggerSeq: 4, stage: 'apply' });
  }, 120000);
});

describe('只被出貨設定或 --patch 影響的列（驗收 E）', () => {
  it('掛不上、紀錄裡沒有任何改動指到它：紀錄逐位元組不變，日誌照舊', async () => {
    const h = home();
    // 紀錄裡有別的東西，讓「逐位元組不變」比的是一份有內容的檔。
    await h.change({ op: 'disable', id: 'skills' });
    const overlay = join(h.dir, 'overlay.yml');
    writeFileSync(
      overlay,
      "- insert:\n    - id: probe-overlay\n      name: './probe.ts'\n      config:\n        ok: false\n",
    );
    chmodSync(overlay, 0o600);
    const before = readFileSync(journalPathOf(h.dir));
    const lines: string[] = [];
    const server = await start(h.env, lines, ['--patch', overlay]);
    expect(await say(server, 'a')).toBeUndefined();
    await server.close();
    running = undefined;
    expect(readFileSync(journalPathOf(h.dir)).equals(before)).toBe(true);
    expect(failedOf(h.dir)).toEqual([]);
    // 日誌裡試組那一段指名它。
    expect(lines.join('\n')).toContain('probe-overlay');
    expect(lines.filter((line) => line.includes('[變更紀錄]'))).toEqual([]);
  }, 60000);
});
