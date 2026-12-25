/**
 * **遙測的識別屬性取自 header，產品路徑上每一條都帶得到**：真 `runServe`、真 `runCli`、真落盤、腳本模型，
 * 後端是 `serve-session-wiring.fixture.ts` 那顆探針。協調器自己的取值在 core 的 `session-telemetry-coordinator.test.ts`。
 *
 * **零憑證、零外部連線**。
 */

import { readFile, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';

import { generationLogFilename, SESSION_LOG_FORMAT_VERSION } from '@nexus/core';
import type { SessionTelemetryRecord } from '@nexus/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runCli } from './cli.js';
import { foldTurn, serveClient } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import type { ScriptedTurn } from './scripted-model.js';
import { scriptedPatchText } from './scripted-serve.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { probeSink, resetProbeSink } from './serve-session-wiring.fixture.js';
import { forkOk, historyEntries, SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';
import { sessionsUnder, sessionOf } from './session-files.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();
const PROBE = new URL('./serve-session-wiring.fixture.ts', import.meta.url).pathname;
const PROBE_ROW = `- insert:\n    - id: wiring-probe\n      name: ${JSON.stringify(PROBE)}\n`;
const NO_PERSISTENCE_ROW = '- id: session-persistence\n  disabled: true\n';

let running: RunningServe | undefined;

beforeEach(() => {
  resetProbeSink();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await running?.close();
  running = undefined;
});

interface Layout {
  readonly home: string;
  /** serve／CLI 的啟動目錄，刻意不是 `--workspace`。 */
  readonly cwd: string;
  readonly workspace: string;
  readonly sessionLog: string;
}

function layout(): Layout {
  return {
    home: temps.tempDir('nexus-identity-home-'),
    cwd: temps.tempDir('nexus-identity-cwd-'),
    workspace: temps.tempDir('nexus-identity-ws-'),
    sessionLog: temps.tempDir('nexus-identity-log-'),
  };
}

function patchFile(where: Layout, turns: readonly ScriptedTurn[], extra = ''): string {
  const path = join(where.home, `p-${String(temps.dirCount())}-${String(Date.now())}.patch.yml`);
  writeFileSync(path, scriptedPatchText(turns, PROBE_ROW + extra));
  return path;
}

async function startServe(where: Layout, turns: readonly ScriptedTurn[]) {
  running = (await runServe({
    argv: [
      '--port',
      '0',
      '--workspace',
      where.workspace,
      '--session-log',
      where.sessionLog,
      '--patch',
      patchFile(where, turns),
    ],
    cwd: where.cwd,
    log: () => undefined,
    env: { [HARNESS_HOME_ENV]: where.home },
    workspaceRootOf: () => where.workspace,
  })) as RunningServe;
  return serveClient(running);
}

async function stopServe(): Promise<void> {
  await running?.close();
  running = undefined;
}

type Client = Awaited<ReturnType<typeof serveClient>>;

async function say(client: Client, thread: string, text: string): Promise<void> {
  const events = await client.openEvents(thread);
  await client.runStart(thread, text);
  await foldTurn(events);
  await events.return?.(undefined);
}

const ledgerOf = (id: string): SessionTelemetryRecord[] =>
  probeSink.records.filter(
    (record) => record.channel === 'ledger' && record.attributes['session.id'] === id,
  );

/** 這一條的每一筆都帶 header 的三格；`parent` 省略＝不能有那個鍵。 */
function expectIdentity(
  records: readonly SessionTelemetryRecord[],
  cwd: string,
  parent?: string,
): void {
  expect(records.length).toBeGreaterThan(0);
  for (const { attributes } of records) {
    expect(attributes['session.format_version']).toBe(SESSION_LOG_FORMAT_VERSION);
    expect(attributes['session.cwd']).toBe(cwd);
    if (parent === undefined) expect(attributes).not.toHaveProperty(['session.parent_id']);
    else expect(attributes['session.parent_id']).toBe(parent);
  }
}

const TURNS: readonly ScriptedTurn[] = [
  { content: '回一' },
  { content: '回二' },
  { content: '回三' },
];

describe('serve：新會話、分叉來的、重啟後續接的', () => {
  it.each(['full', 'feedback-only'] as const)(
    '%s：每一筆都帶 header 的識別屬性',
    async (sharing) => {
      probeSink.sharing = sharing;
      const where = layout();
      const feedback = async (client: Client, thread: string): Promise<void> => {
        if (sharing === 'feedback-only') await client.feedbackRecord(thread, { text: '評語' });
      };
      let client = await startServe(where, TURNS);
      await say(client, 'src', '一');
      await say(client, 'src', '二');
      const tails = (await historyEntries(client, 'src')).flatMap((entry) =>
        entry.kind === 'ai' && entry.turnTail === true ? [entry.messageId!] : [],
      );
      const child = await forkOk(client, 'src', tails[0]!);
      await say(client, child, '子');
      await feedback(client, 'src');
      await feedback(client, child);
      await stopServe();
      expectIdentity(ledgerOf('src'), where.cwd);
      expectIdentity(ledgerOf(child), where.cwd, 'src');

      resetProbeSink();
      probeSink.sharing = sharing;
      client = await startServe(where, TURNS);
      await say(client, 'src', '三');
      await say(client, child, '子二');
      await feedback(client, 'src');
      await feedback(client, child);
      await stopServe();
      // 接上就補送的那幾筆也在內：`full` 從第一顆起，分叉來的從繼承標記起。
      expect(ledgerOf('src')[0]!.attributes['event.seq']).toBe(0);
      expectIdentity(ledgerOf('src'), where.cwd);
      expectIdentity(ledgerOf(child), where.cwd, 'src');
    },
    60_000,
  );

  it('續接舊一版格式的日誌：版本是目前版本，舊事件的 seq 與內容不變', async () => {
    const where = layout();
    await say(await startServe(where, TURNS), 'old', '一');
    await stopServe();
    const before = ledgerOf('old').map((r) => [r.attributes['event.seq'], r.body]);

    const current = (await sessionOf(where.sessionLog, 'old')).logPath;
    const older = SESSION_LOG_FORMAT_VERSION - 1;
    const [first, ...rest] = (await readFile(current, 'utf8')).split('\n');
    await writeFile(
      join(dirname(current), generationLogFilename(older)),
      [JSON.stringify({ ...(JSON.parse(first!) as object), version: older }), ...rest].join('\n'),
    );
    await rm(current);

    resetProbeSink();
    await say(await startServe(where, TURNS), 'old', '二');
    await stopServe();
    const after = ledgerOf('old');
    expectIdentity(after, where.cwd);
    expect(after.slice(0, before.length).map((r) => [r.attributes['event.seq'], r.body])).toEqual(
      before,
    );
  }, 60_000);
});

const DISPATCH_TURNS: readonly ScriptedTurn[] = [
  {
    content: '委派。',
    toolCalls: [
      {
        name: 'subagent',
        args: { description: '幹活', subagent_type: 'general-purpose', run_in_background: true },
      },
    ],
  },
  { content: '子代理做完了。' },
  { content: '收到。' },
];

/** 等到子代理那一份有 `turnEnds` 顆 `turn/end` 送到後端。 */
async function subagentRecords(turnEnds: number): Promise<SessionTelemetryRecord[]> {
  return vi.waitFor(
    () => {
      const records = probeSink.records.filter(
        (record) =>
          record.channel === 'ledger' && String(record.attributes['session.id']).startsWith('a/'),
      );
      expect(records.filter((r) => r.attributes['event.type'] === 'turn/end').length).toBe(
        turnEnds,
      );
      return records;
    },
    { timeout: SERVE_TEST_TIMEOUT_MS, interval: 25 },
  );
}

describe('serve：子代理', () => {
  it('新派的與重啟後冷復活的都帶主對話的 id 與啟動目錄', async () => {
    const where = layout();
    await say(await startServe(where, DISPATCH_TURNS), 'a', '請派一個子代理');
    const fresh = await subagentRecords(1);
    expectIdentity(fresh, where.cwd, 'a');
    const runId = String(fresh[0]!.attributes['session.id']).slice('a/'.length);
    await stopServe();

    resetProbeSink();
    const client = await startServe(where, [{ content: '醒了。' }, { content: '收到。' }]);
    expect(await client.subagentSend('a', runId, '再來')).toMatchObject({ type: 'success' });
    const cold = await subagentRecords(2);
    expect(cold[0]!.attributes['event.seq']).toBe(0);
    expectIdentity(cold, where.cwd, 'a');
  }, 60_000);
});

describe('serve：分叉出來的對話派子代理', () => {
  it('子代理的 parent_id 是那條分叉的 id，不是分叉的來源', async () => {
    const where = layout();
    const client = await startServe(where, DISPATCH_TURNS);
    await say(client, 'a', '請派一個子代理');
    const tails = (await historyEntries(client, 'a')).flatMap((entry) =>
      entry.kind === 'ai' && entry.turnTail === true ? [entry.messageId!] : [],
    );
    const child = await forkOk(client, 'a', tails[0]!);
    await say(client, child, '再派一個');
    const records = await vi.waitFor(
      () => {
        const found = probeSink.records.filter((record) =>
          String(record.attributes['session.id']).startsWith(`${child}/`),
        );
        expect(found.map((record) => record.attributes['event.type'])).toContain('turn/end');
        return found;
      },
      { timeout: SERVE_TEST_TIMEOUT_MS ?? 30_000, interval: 25 },
    );
    expectIdentity(records, where.cwd, child);
  }, 60_000);
});

describe('CLI', () => {
  async function cli(where: Layout, argv: readonly string[]): Promise<void> {
    const input = new PassThrough();
    input.end('嗨\n/exit\n');
    await runCli({
      argv,
      cwd: where.cwd,
      env: { [HARNESS_HOME_ENV]: where.home },
      input,
      output: new PassThrough(),
      printer: { log: () => undefined, error: () => undefined },
    });
  }

  it(
    '新會話與 --resume',
    async () => {
      const where = layout();
      const patch = patchFile(where, TURNS);
      await cli(where, ['--patch', patch, '--session-log', where.sessionLog]);
      expectIdentity(ledgerOf('cli'), where.cwd);
      const [run] = await sessionsUnder(where.sessionLog);

      resetProbeSink();
      await cli(where, ['--patch', patch, '--resume', run!.directory]);
      expect(ledgerOf('cli')[0]!.attributes['event.seq']).toBe(0);
      expectIdentity(ledgerOf('cli'), where.cwd);
    },
    SERVE_TEST_TIMEOUT_MS,
  );

  it(
    '關掉落盤：沒有 header，值照樣跟會寫進 header 的一樣',
    async () => {
      const where = layout();
      await cli(where, ['--patch', patchFile(where, TURNS, NO_PERSISTENCE_ROW)]);
      expectIdentity(ledgerOf('cli'), where.cwd);
    },
    SERVE_TEST_TIMEOUT_MS,
  );
});
