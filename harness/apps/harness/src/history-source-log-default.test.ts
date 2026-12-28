/**
 * 模型歷史只從會話日誌推：沒有 `history-source` 這一列、CLI 只收 `log`、patch 或舊清單還指到那一列時的處置、
 * 老日誌續接的預告與拋錯。
 */

import { appendFile, cp, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { SESSION_LOG_FORMAT_VERSION } from '@nexus/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNexusAgent, DEFAULT_HISTORY_SOURCE } from './agent-factory.js';
import { createCliAgent } from './assembly-root.js';
import { runCli } from './cli.js';
import { createCordisRoot } from './cordis-root.js';
import { foldTurn, serveClient, shippedPlugins } from './fixtures.js';
import { toAgentInvocation } from './messages.js';
import { repositoryRoot } from './repository-root.js';
import { loadPluginConfig } from './plugin-config.js';
import { runServe } from './serve-run.js';
import { collectToolCatalog } from './tool-catalog.js';
import type { RunningServe } from './serve-run.js';
import { assemblyDropsOf, startupWarning } from './startup-audit.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { convertLegacyTwoFilesToGenerations } from './session-files.fixture.js';
import { SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';

const temps = useTempDirs();

let scratch: string;

beforeEach(async () => {
  scratch = temps.tempDir('nexus-history-source-default-');
});

const REMOVED_NOTE =
  '`history-source` 這一列已移除，模型歷史固定從會話日誌推（`log`），`state`、`shadow` 不再收。' +
  'patch 檔或自己那份 cordis.yml 裡有 `id: history-source` 的條目就整條刪掉。' +
  '變更紀錄 plugin-journal.jsonl 裡的舊筆不用動、也不要手刪，只是每次啟動多一行警告。' +
  '完整說明在 `v0.7.0` 標籤的 docs/upgrade-guide/v0.6.4/history-source-state-shadow-removed/guide.md。';

describe('預設與拒收', () => {
  it('沒指定的來源是 log', () => {
    expect(DEFAULT_HISTORY_SOURCE).toBe('log');
  });

  it('出貨清單經產品組裝（createCliAgent）：log，清單上沒有 history-source 這一列', async () => {
    const plugins = await shippedPlugins();
    expect(plugins.some((entry) => entry.id === 'history-source')).toBe(false);
    const built = await createCliAgent({ live: false }, plugins, scratch);
    await built.dispose();
    expect(built.historySource).toBe('log');
  });

  it('--history-source log 與不給一樣：log', async () => {
    const built = await createCliAgent(
      { live: false, historySource: 'log' },
      await shippedPlugins(),
      scratch,
    );
    await built.dispose();
    expect(built.historySource).toBe('log');
  });

  it('patch 指到已移除的 history-source（寫 state 或 shadow）：警告講要刪什麼、照樣跳過，仍是 log', async () => {
    for (const source of ['state', 'shadow']) {
      const file = join(scratch, `row-${source}.patch.yml`);
      await writeFile(file, JSON.stringify([{ id: 'history-source', config: { source } }]));
      const said: string[] = [];
      const loaded = await loadPluginConfig({ overlays: [file], warn: (m) => void said.push(m) });
      const built = await createCliAgent({ live: false }, loaded.plugins, scratch);
      await built.dispose();
      expect(built.historySource).toBe('log');
      expect(said).toHaveLength(1);
      expect(said[0]).toBe(`patch：${REMOVED_NOTE}這一條跳過。`);
    }
  });

  it('patch 插一列掛 #settings/history-source：模組已不在，那一列掉下來並警告，仍是 log', async () => {
    const file = join(scratch, 'row-insert.patch.yml');
    await writeFile(
      file,
      JSON.stringify([
        {
          insert: [
            {
              id: 'history-source',
              name: '#settings/history-source',
              config: { source: 'state' },
            },
          ],
        },
      ]),
    );
    const loaded = await loadPluginConfig({ overlays: [file], warn: () => {} });
    const built = await createCliAgent({ live: false }, loaded.plugins, scratch);
    await built.dispose();
    expect(built.historySource).toBe('log');
    const lines = startupWarning(loaded, assemblyDropsOf(loaded, built.dropped), built.warnings);
    expect(lines[0]).toBe('警告：1 列沒有掛上，其餘照樣起來：');
    expect(lines[1]).toMatch(/^ {2}history-source（/u);
  });

  it('自己 copy 的舊 cordis.yml 還留著 history-source 那一列：載入時那一列掉下來並警告，仍是 log', async () => {
    const shipped = await readFile(
      join(repositoryRoot(), 'harness/apps/harness/cordis.yml'),
      'utf8',
    );
    const copy = `${shipped}\n- id: history-source\n  name: '#settings/history-source'\n  config:\n    source: state\n`;
    const file = join(scratch, 'cordis.copy.yml');
    await writeFile(file, copy);
    const loaded = await loadPluginConfig({ shipped: file });
    const built = await createCliAgent({ live: false }, loaded.plugins, scratch);
    await built.dispose();
    expect(built.historySource).toBe('log');
    const lines = startupWarning(loaded, assemblyDropsOf(loaded, built.dropped), built.warnings);
    expect(lines[0]).toBe('警告：1 列沒有掛上，其餘照樣起來：');
  });

  it('經 cordis 根（樹上入口與兩個產品入口走的那條）、不帶旗標：log', async () => {
    const root = createCordisRoot();
    try {
      const assembly = await root.boot('cli', {
        plugins: (await loadPluginConfig({})).plugins,
        cwd: scratch,
      });
      const built = await assembly.create({ live: false });
      await built.dispose();
      expect(built.historySource).toBe('log');
    } finally {
      await root.dispose();
    }
  });

  it('工具目錄的產品組裝接著日誌：不明寫 state 也跑得完', async () => {
    await expect(collectToolCatalog(repositoryRoot())).resolves.not.toHaveLength(0);
  });

  it('裸 createNexusAgent：預設是 log，沒接日誌的第一次模型呼叫就拋，不退回 state', async () => {
    const { ScriptedChatModel } = await import('./scripted-model.js');
    const built = await createNexusAgent({
      model: new ScriptedChatModel({ turns: [{ content: '好。' }] }),
      plugins: [],
    });
    try {
      expect(built.historySource).toBe('log');
      await expect(
        built.agent.invoke(toAgentInvocation('看一下。'), { configurable: { thread_id: 'bare' } }),
      ).rejects.toThrow('不退回 state');
    } finally {
      await built.dispose();
    }
  });
});

const FIXTURES = fileURLToPath(new URL('./fixtures/session-format/', import.meta.url));
const FIXTURE_CWD = '/private/var/tmp/nexus-session-format-cwd';

/** 老日誌：每份在 CLI 上寫得出 `cli` 這條會話、而且推不回模型歷史的夾具（`expected.json` 的 `replay.kind`）。 */
const UNREPLAYABLE_CLI = ['v2', 'v3', 'v4', 'v8'] as const;
/** 對照：推得回來的。 */
const REPLAYABLE_CLI = [
  'v9',
  'v10',
  'v12',
  'v13',
  'v14',
  'v49',
  'v52',
  'v53',
  'v54',
  'v55',
  'v56',
] as const;

/** 續接一份夾具，不帶 `--history-source`（產品預設）。 */
async function resumeFixtureDefault(name: string): Promise<string> {
  const dir = join(scratch, `${name}-default`);
  await cp(join(FIXTURES, name), dir, { recursive: true });
  await convertLegacyTwoFilesToGenerations(dir);
  const lines: string[] = [];
  const input = new PassThrough();
  input.end('還在嗎\n/exit\n');
  await runCli({
    argv: ['--resume', dir],
    cwd: FIXTURE_CWD,
    input,
    output: new PassThrough(),
    printer: { log: (line) => void lines.push(line), error: (line) => void lines.push(line) },
  });
  return lines.join('\n');
}

/** 以 `--history-source log` 續接一份夾具，回標準錯誤與標準輸出合起來的文字。 */
async function resumeFixture(name: string): Promise<string> {
  const dir = join(scratch, name);
  await cp(join(FIXTURES, name), dir, { recursive: true });
  await convertLegacyTwoFilesToGenerations(dir);
  const lines: string[] = [];
  const input = new PassThrough();
  input.end('還在嗎\n/exit\n');
  await runCli({
    argv: ['--resume', dir, '--history-source', 'log'],
    cwd: FIXTURE_CWD,
    input,
    output: new PassThrough(),
    printer: { log: (line) => void lines.push(line), error: (line) => void lines.push(line) },
  });
  return lines.join('\n');
}

const FORECAST = '第一輪會失敗';
const THROWN = '這條對話的日誌推不回模型歷史';

describe('老日誌續接：log 下「預告」與「第一次模型呼叫真的拋」逐份對得上', () => {
  it.each(UNREPLAYABLE_CLI)(
    '%s：印了預告，也真的拋，訊息只列另開一條對話，沒有退回 state 的出路',
    async (name) => {
      const out = await resumeFixture(name);
      expect(out).toContain(FORECAST);
      expect(out).toContain(THROWN);
      expect(out).not.toContain('source: state');
      expect(out).not.toContain('--history-source state');
      expect(out).toContain('另開一條對話');
      expect(out).not.toContain('對話從空的開始');
    },
  );

  it('CLI 不帶 --history-source：預設就是 log（老日誌印預告、也真的拋）', async () => {
    const out = await resumeFixtureDefault('v2');
    expect(out).toContain(FORECAST);
    expect(out).toContain(THROWN);
  });

  it.each(REPLAYABLE_CLI)('%s：推得回來，沒有預告，也沒有拋', async (name) => {
    const out = await resumeFixture(name);
    expect(out).not.toContain(FORECAST);
    expect(out).not.toContain(THROWN);
  });
});

/** 讓一條 serve thread 的日誌變成「一輪叫過模型卻沒有回覆」的老格式（同 `conversation-restore.test.ts` 的 CLI 版）。 */
async function ageServeThread(root: string, threadId: string): Promise<void> {
  const files = (await readdir(root, { recursive: true })).filter((name) =>
    name.endsWith(`${threadId}/session.v${String(SESSION_LOG_FORMAT_VERSION)}.jsonl`),
  );
  expect(files).toHaveLength(1);
  const file = join(root, files[0]!);
  // 第一行是 header，不佔 seq。
  const next = (await readFile(file, 'utf8')).trim().split('\n').length - 1;
  const tail = [
    { type: 'turn/start', data: { kind: 'message', text: '舊的一輪' } },
    { type: 'model/start', data: {} },
    { type: 'model/end', data: {} },
    { type: 'turn/end', data: {} },
  ];
  await appendFile(
    file,
    `${tail.map((event, index) => JSON.stringify({ ...event, seq: next + index, time: 1 })).join('\n')}\n`,
  );
}

describe('serve：老日誌 thread 在 log 下，客戶端實際收到什麼', () => {
  let running: RunningServe | undefined;

  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  async function start(root: string, lines: string[], extra: string[] = []): Promise<RunningServe> {
    const server = await runServe({
      argv: ['--port', '0', '--session-log', root, ...extra],
      log: (line) => void lines.push(line),
      env: {},
    });
    running = server;
    return server as RunningServe;
  }

  async function say(server: RunningServe, threadId: string, prompt: string) {
    const client = await serveClient(server);
    const events = await client.openEvents(threadId);
    await client.runStart(threadId, prompt);
    const state = await foldTurn(events);
    await events.return?.(undefined);
    return state;
  }

  it(
    '推得回來的 thread（沒動它）：log 下接得上、這一輪完成',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = join(scratch, 'serve-logs');
      const first = await start(root, []);
      expect((await say(first, 'alpha', '第一句')).status).not.toBe('failed');
      await first.close();
      running = undefined;

      const lines: string[] = [];
      const second = await start(root, lines);
      const resumed = await say(second, 'alpha', '還在嗎');
      expect(resumed.status).toBe('idle');
      expect(resumed.entries.some((entry) => entry.kind === 'ai' && !entry.streaming)).toBe(true);
      expect(lines.join('\n')).toContain('[會話日誌] thread "alpha" 接回來了：對話照日誌推回模型');
    },
  );

  it(
    '推不回來的 thread：客戶端收到失敗與完整的出路訊息；預告寫進伺服器日誌',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = join(scratch, 'serve-logs');
      const first = await start(root, []);
      await say(first, 'alpha', '第一句');
      await first.close();
      running = undefined;
      await ageServeThread(root, 'alpha');

      const lines: string[] = [];
      const second = await start(root, lines);
      const state = await say(second, 'alpha', '還在嗎');

      expect(state.status).toBe('failed');
      expect(state.error).toContain('這條對話的日誌推不回模型歷史（reply-missing，第 ');
      expect(state.error).not.toContain('source: state');
      expect(state.error).toContain('另開一條對話');
      expect(state.errorCode).toBe('UNKNOWN');
      const server = lines.join('\n');
      expect(server).toContain(
        '[會話日誌] thread "alpha" 接回來了：這條對話推不回模型歷史，第一輪會失敗：',
      );
      expect(server).toMatch(/thread "alpha" run ".+" 失敗（日誌第 \d+ 筆）：UNKNOWN/u);
    },
  );

  it(
    '同一條推不回來的 thread，patch 寫 history-source 為 state 也沒用：警告那一列已移除，這一輪照樣失敗',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = join(scratch, 'serve-logs');
      const first = await start(root, []);
      await say(first, 'alpha', '第一句');
      await first.close();
      running = undefined;
      await ageServeThread(root, 'alpha');

      const lines: string[] = [];
      const patch = join(scratch, 'state.patch.yml');
      await writeFile(
        patch,
        JSON.stringify([{ id: 'history-source', config: { source: 'state' } }]),
      );
      const second = await start(root, lines, ['--patch', patch]);
      expect((await say(second, 'alpha', '還在嗎')).status).toBe('failed');
      expect(lines.join('\n')).not.toContain('對話從空的開始');
    },
  );
});
