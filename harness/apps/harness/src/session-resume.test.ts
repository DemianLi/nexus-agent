/**
 * CLI 的 `--resume`：會話 resume 的門 A 真的開了——
 * [#251](https://github.com/DemianLi/nexus-agent/issues/251) 的端到端驗收。
 *
 * 形狀（seed 是一個建構選項、`SessionStore` 多了 `resume`）在 `session-resume-doors.test.ts`
 * 與 `sandbox-mode.test.ts`；`session/end-seed` 的重設在各自的配套入口測試裡。這一檔只問
 * **兩次真的 `runCli`**：上一次留下什麼、這一次接回來什麼、檔案被寫成什麼樣。
 *
 * ## 前提先釘死
 *
 * 沙箱模式的預設是 `workspace-write`，所以「接回來的是 `workspace-write`」證不了任何事——
 * 一份從預設出發的新日誌也長那樣。所以第一次跑**切成 `read-only`**，而且配一條沒給
 * `--resume` 的對照：同一個工作區、同一份清單，起始那一格是 `workspace-write`。
 */

import { OPTIONAL_ROWS_PATCH } from './fixtures.js';
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AIMessage } from '@langchain/core/messages';

import {
  generationLogFilename,
  SESSION_LOG_FORMAT_VERSION,
  SessionAlreadyOwnedError,
  toLoggedMessage,
} from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { GOAL_COMMAND_NAME } from '@nexus/plugin-goal';
import {
  PLAN_ALREADY_ACTIVE_MESSAGE,
  PLAN_COMMAND_NAME,
  PLAN_ENTERED_MESSAGE,
  RESUMED_PLAN_MODE_NOTICE,
} from '@nexus/plugin-plan-mode';

import { parseCliArgs, runCli } from './cli.js';
import {
  assertSameWorkspaceRoot,
  ResumeCwdConflictError,
  ResumeWorkspaceConflictError,
} from './resume-guards.js';
import {
  LEGACY_TWO_FILE_FORMAT_VERSION,
  rewriteSessionHeader,
  sessionEventsOf,
  sessionHeaderOf,
  sessionsUnder,
} from './session-files.fixture.js';
import {
  legacyTwoFilePathsIn,
  openJsonlSessionStore,
  sessionPathsIn,
} from './jsonl-session-store.js';
import { PERMISSION_COMMAND_NAME } from '@nexus/permission-presets';

/** 分開收 stdout 與 stderr：不變量違規走的是後者。 */
function recorder() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    printer: {
      log: (line: string) => void out.push(line),
      error: (line: string) => void err.push(line),
    },
    stdout: () => out.join('\n'),
    stderr: () => err.join('\n'),
  };
}

/**
 * 跑一次 CLI；`lines` 給了就是 REPL，餵完就結束。
 *
 * `cwd` 不給就是這個行程的 `process.cwd()`——`firstRun` 寫進 header 的也是它。
 */
async function cli(argv: readonly string[], lines = '/exit\n', cwd?: string) {
  const { printer, stdout, stderr } = recorder();
  const input = new PassThrough();
  input.end(lines);
  await runCli({
    argv: ['--patch', OPTIONAL_ROWS_PATCH, ...argv],
    input,
    output: new PassThrough(),
    printer,
    ...(cwd !== undefined && { cwd }),
  });
  return { stdout: stdout(), stderr: stderr() };
}

/** 讀一份 jsonl 日誌。 */
/** run 目錄裡 root（`cli`）那一份的事件，經 `session-files.fixture.ts`（#1868）。 */
function readLog(runDir: string): Promise<SessionEvent[]> {
  return sessionEventsOf(runDir, 'cli');
}

/** 同一份的日誌檔（世代檔：第一行是 header 行，事件從第二行起）。只給要動位元組的（補行、改行、截尾、比原文）。 */
function logOf(runDir: string): string {
  return sessionPathsIn(runDir, 'cli').log;
}

/** 世代檔的 header 行（不含換行）與其後的事件本文。 */
async function splitGeneration(runDir: string): Promise<{ headerLine: string; body: string }> {
  const text = await readFile(logOf(runDir), 'utf8');
  const newline = text.indexOf('\n');
  return { headerLine: text.slice(0, newline), body: text.slice(newline + 1) };
}

/**
 * 把 run 目錄裡 `cli` 那一份換成舊兩檔（v0.5.19 以前寫的樣子），給驗續接遷移的用：header 是世代檔的 header 行拿掉 `type`、
 * 版號換成 `version`，日誌是世代檔第二行起的原樣本文。會話目錄刪掉：留著的話兩種佈局並存，讀方拒讀。舊路徑的墓碑被這份
 * header 蓋掉。
 *
 * @returns 寫進舊路徑的 header。
 */
async function toLegacyTwoFile(runDir: string, version: number): Promise<Record<string, unknown>> {
  const { headerLine, body } = await splitGeneration(runDir);
  const { type: _type, ...fields } = JSON.parse(headerLine) as Record<string, unknown>;
  const header = { ...fields, version };
  const legacy = legacyTwoFilePathsIn(runDir, 'cli');
  await writeFile(legacy.header, JSON.stringify(header));
  await writeFile(legacy.log, body);
  await rm(sessionPathsIn(runDir, 'cli').sessionDirectory, { recursive: true });
  return header;
}

/** 在 `cli` 的會話目錄裡寫一份比這一版新的世代檔：這一版的世代檔原樣抄過去，只把 header 行的版號換成下一版。 */
async function plantNewerGeneration(runDir: string): Promise<string> {
  const { headerLine, body } = await splitGeneration(runDir);
  const header = JSON.parse(headerLine) as Record<string, unknown>;
  const newer = join(
    sessionPathsIn(runDir, 'cli').sessionDirectory,
    generationLogFilename(SESSION_LOG_FORMAT_VERSION + 1),
  );
  await writeFile(
    newer,
    `${JSON.stringify({ ...header, version: SESSION_LOG_FORMAT_VERSION + 1 })}\n${body}`,
  );
  return newer;
}

let workspace: string;
let logs: string;

/**
 * **熱身：第一次 `runCli` 的一次性成本不能算在第一條測試頭上**
 * （[#1382](https://github.com/DemianLi/nexus-agent/issues/1382)）。
 *
 * 這個檔每條測試都是真的 `runCli`——整份出廠 plugin 清單（約 144 次動態 `import()`）與 agent 都從頭建。
 * 那些 import 與初始化只在**這個檔的第一次呼叫**付一次，之後都在模組快取裡：本機實測第一次約 220ms、之後約 20ms
 * （第一條測試含兩次 `runCli`，約 505ms，其餘每條 30–70ms）。冷成本因此全落在檔案裡的第一條，
 * 而那一條跟別條一樣只有預設的 5 秒。
 *
 * CI 吃緊時（#1380 第一次跑：這一份 shard import 就花 134s）冷成本放大到超過 5 秒，第一條逾時，
 * 其餘 34 條合計只花約 5.4 秒、一條沒掛。所以**把冷成本搬到這裡、給它一個明講的逾時**，每條測試都只量熱路徑，
 * 不放寬全域逾時、也不替某一條單獨加時間——加時間只是把一個一次性的成本繼續算在不相干的測試上。
 *
 * 這一次的工作區與日誌目錄是自己的、跑完即丟，不碰任何一條測試要看的檔案。
 */
beforeAll(async () => {
  const warmWorkspace = await mkdtemp(join(tmpdir(), 'nexus-resume-warm-ws-'));
  const warmLogs = await mkdtemp(join(tmpdir(), 'nexus-resume-warm-logs-'));
  try {
    await cli(['--workspace', warmWorkspace, '--session-log', warmLogs]);
  } finally {
    await rm(warmWorkspace, { recursive: true, force: true });
    await rm(warmLogs, { recursive: true, force: true });
  }
}, 60_000);

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'nexus-resume-ws-'));
  logs = await mkdtemp(join(tmpdir(), 'nexus-resume-logs-'));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
  await rm(logs, { recursive: true, force: true });
});

/** 第一次跑：切成 read-only、建一個目標，然後離開。回那一次的 run 目錄。 */
async function firstRun(): Promise<string> {
  await cli(
    ['--workspace', workspace, '--session-log', logs],
    `/${PERMISSION_COMMAND_NAME} read-only\n/${GOAL_COMMAND_NAME} 把測試修綠\n/exit\n`,
  );
  const entries = await readdir(logs);
  expect(entries).toHaveLength(1);
  return join(logs, entries[0]!);
}

describe('接回來的是日誌那一半', () => {
  it('上一次切成 read-only，`--resume` 回來還是 read-only，目標在但要人重新授權', async () => {
    const runDir = await firstRun();
    const { stdout, stderr } = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PERMISSION_COMMAND_NAME}\n/${GOAL_COMMAND_NAME}\n/exit\n`,
    );

    expect(stdout).toContain('起始 mode: read-only（從續接的日誌來）');
    // `/permission` 不帶引數報的是**控制器此刻那一格**（推導出的組合與兩顆旋鈕的值），也就是 fence 讀的那一顆。
    expect(stdout).toMatch(/目前.*read-only/);
    // 目標回來了，相位 active，但授權打回 disarmed——所以提示的是 `/goal resume`。
    expect(stdout).toContain('目標：把測試修綠');
    expect(stdout).toContain('狀態：進行中');
    expect(stdout).toContain(`/${GOAL_COMMAND_NAME} resume`);
    // 披露照實講回來的是什麼。這一次只打了命令，日誌上沒有對話；有對話的那半在 `conversation-restore.test.ts`。
    expect(stdout).toContain(
      '續接：沙箱模式、計劃模式與目標照日誌回來；日誌裡還沒有對話；會話歷史檔沒有回來',
    );
    expect(stderr).not.toContain('[不變量]');
  });

  it('對照：同一個工作區不給 `--resume`，起始那一格是 workspace-write', async () => {
    await firstRun();
    const { stdout } = await cli(['--workspace', workspace]);
    expect(stdout).toContain('起始 mode: workspace-write，');
    expect(stdout).not.toContain('從續接的日誌來');
  });
});

describe('計劃模式跟著回來', () => {
  /**
   * `plan/mode` 是第一顆要**熬過** `session/end-seed` 的狀態——別的配套入口都在那顆標記上
   * 重設，所以「在 end-seed 歸零」是這一帶最順手寫錯的那一種。驗收要接**兩次**：第二次
   * 讀到的日誌上有兩顆標記，而模式得跨過兩顆。
   */
  it('上一次開了計劃模式，接回來還在；再接一次也還在', async () => {
    await cli(['--workspace', workspace, '--session-log', logs], `/${PLAN_COMMAND_NAME}\n/exit\n`);
    const entries = await readdir(logs);
    const runDir = join(logs, entries[0]!);

    const once = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PLAN_COMMAND_NAME}\n/exit\n`,
    );
    expect(once.stdout).toContain(PLAN_ALREADY_ACTIVE_MESSAGE);
    // **接回來的是一個 CLI 收不了核准的狀態**：計劃交不出去，唯一的出路是人打 `/plan off`。
    // 以前這個狀態跨不過重啟，現在跨得過，所以要在一開始就講，不是等模型被拒了才知道。
    expect(once.stdout).toContain(RESUMED_PLAN_MODE_NOTICE);
    const lines = once.stdout.split('\n');
    const noticeAt = lines.indexOf(RESUMED_PLAN_MODE_NOTICE);
    expect(noticeAt).toBeGreaterThan(lines.findIndex((line) => line.startsWith('會話日誌：')));
    expect(noticeAt).toBeLessThan(lines.findIndex((line) => line.startsWith('續行：')));
    expect(once.stderr).not.toContain(RESUMED_PLAN_MODE_NOTICE);
    const twice = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PLAN_COMMAND_NAME}\n/exit\n`,
    );
    expect(twice.stdout).toContain(PLAN_ALREADY_ACTIVE_MESSAGE);
    expect(twice.stderr).not.toContain('[不變量]');

    const events = await readLog(runDir);
    expect(events.filter((event) => event.type === 'session/end-seed')).toHaveLength(2);
    // 開過一次，之後兩次都是「已經在裡面」——只有一顆。
    expect(events.filter((event) => event.type === 'plan/mode')).toEqual([
      expect.objectContaining({ data: { active: true } }),
    ]);
  });

  it('對照：同一個工作區不給 `--resume`，計劃模式是關的，也不講那一行', async () => {
    await cli(['--workspace', workspace, '--session-log', logs], `/${PLAN_COMMAND_NAME}\n/exit\n`);
    const { stdout } = await cli(['--workspace', workspace], `/${PLAN_COMMAND_NAME}\n/exit\n`);
    expect(stdout).toContain(PLAN_ENTERED_MESSAGE);
    expect(stdout).not.toContain(RESUMED_PLAN_MODE_NOTICE);
  });

  it('接回來的計劃模式是關的：不講那一行', async () => {
    await cli(
      ['--workspace', workspace, '--session-log', logs],
      `/${PLAN_COMMAND_NAME}\n/${PLAN_COMMAND_NAME} off\n/exit\n`,
    );
    const runDir = join(logs, (await readdir(logs))[0]!);
    const { stdout } = await cli(['--workspace', workspace, '--resume', runDir]);
    expect(stdout).not.toContain(RESUMED_PLAN_MODE_NOTICE);
  });
});

describe('往原檔續寫', () => {
  it('seq 從上一次的長度接下去，中間只有一顆 `session/end-seed`，header 升到這一版', async () => {
    const runDir = await firstRun();
    const before = await readLog(runDir);
    // 讓這一份看起來是上一版寫的舊兩檔：續接要把它遷成這一版的世代（續寫進去的是這一版的詞彙）。
    const header = await toLegacyTwoFile(runDir, LEGACY_TWO_FILE_FORMAT_VERSION);

    await cli(['--workspace', workspace, '--resume', runDir]);

    const after = await readLog(runDir);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.map((event) => event.seq)).toEqual(after.map((_, index) => index));
    expect(after.filter((event) => event.type === 'session/end-seed')).toEqual([
      expect.objectContaining({ seq: before.length }),
    ]);
    const rewritten = await sessionHeaderOf(runDir, 'cli');
    expect(rewritten.storedFormatVersion).toBe(SESSION_LOG_FORMAT_VERSION);
    expect(rewritten.header).toEqual({ ...header, version: SESSION_LOG_FORMAT_VERSION });
    // 沒有另開目錄：續接不是把舊的抄進新的。
    expect(await readdir(logs)).toHaveLength(1);
  });
});

describe('接第二次', () => {
  /**
   * 續接 → 做事 → 離開 → 再續接，是一般使用者的路徑。第二次讀到的是**自己這一版蓋過的
   * header**，seed 裡已經有一顆 end-seed，而配套入口要認的是**最後那一顆**。
   */
  it('中間有做事：兩顆 end-seed，第二次接回來的是第二段的狀態', async () => {
    const runDir = await firstRun();
    await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PERMISSION_COMMAND_NAME} workspace-write\n說點什麼\n/exit\n`,
    );
    const { stdout, stderr } = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PERMISSION_COMMAND_NAME}\n說點什麼\n/exit\n`,
    );

    expect(stdout).toContain('起始 mode: workspace-write（從續接的日誌來）');
    expect(stderr).not.toContain('[不變量]');
    const after = await readLog(runDir);
    expect(after.map((event) => event.seq)).toEqual(after.map((_, index) => index));
    expect(after.filter((event) => event.type === 'session/end-seed')).toHaveLength(2);
  });

  /**
   * 帶 `--workspace` 走不到這一格：沙箱控制器每次起來都寫一顆 `sandbox/mode`，seed 不會停在
   * end-seed。所以用一次**沒有 fence** 的跑——日誌上一顆模式都沒有，續接也不必配
   * `--workspace`。
   */
  it('中間什麼都沒做：seed 已經停在 end-seed，不再補第二顆', async () => {
    await cli(['--session-log', logs], `/${GOAL_COMMAND_NAME} 把測試修綠\n/exit\n`);
    const entries = await readdir(logs);
    expect(entries).toHaveLength(1);
    const runDir = join(logs, entries[0]!);
    await cli(['--resume', runDir]);
    const once = await readLog(runDir);
    await cli(['--resume', runDir]);
    const twice = await readLog(runDir);

    expect(twice).toEqual(once);
    // 尾巴是 end-seed 加上續接寫的 `session/resumed`（#1138）；第二次內容相同不疊，所以兩次一模一樣。
    expect(twice.slice(-2).map((event) => event.type)).toEqual([
      'session/end-seed',
      'session/resumed',
    ]);
  });
});

describe('尾巴', () => {
  /**
   * 上一個行程當在輪中、一個命令沒落定、最後一行寫到一半——三件事都是當掉的常態。
   *
   * 截掉半行是讀方的事，不重設 turn 與命令的開關是配套入口的事；三件任何一件沒做，
   * 這一條都會紅：半行會讓續寫的第一行黏成壞行，另外兩件會讓 stderr 出現 `[不變量]`。
   */
  it('當在輪中、命令沒落定、最後一行寫到一半：接得回來，不報違規，半行被截掉', async () => {
    const runDir = await firstRun();
    const logPath = logOf(runDir);
    const before = await readLog(runDir);
    const next = before.length;
    const tail: SessionEvent[] = [
      { type: 'turn/start', seq: next, time: 1, data: { kind: 'message', text: '跑到一半' } },
      {
        type: 'command/run',
        seq: next + 1,
        time: 1,
        data: { commandId: 'cmd-dead-1', name: 'plan', args: '', source: { kind: 'user' } },
      },
    ] as SessionEvent[];
    await appendFile(logPath, `${tail.map((event) => JSON.stringify(event)).join('\n')}\n`);
    await appendFile(logPath, '{"type":"turn/end","seq":');

    const { stderr } = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PERMISSION_COMMAND_NAME}\n說點什麼\n/exit\n`,
    );

    expect(stderr).not.toContain('[不變量]');
    const after = await readLog(runDir);
    expect(after.map((event) => event.seq)).toEqual(after.map((_, index) => index));
    // 當掉那一輪的收尾補在 end-seed 前面（#721）；命令沒落定那一顆不屬於這張卡，沒有補。
    expect(after[next + 2]).toMatchObject({
      type: 'turn/end',
      seq: next + 2,
      data: { reason: { kind: 'interrupted' } },
    });
    expect(after[next + 3]).toMatchObject({ type: 'session/end-seed', seq: next + 3 });
  });

  /**
   * 當掉那一輪的收尾寫回檔上（[#721](https://github.com/DemianLi/nexus-agent/issues/721)）：一次工具呼叫記了
   * `tool/call`、沒有結果，續接之後檔上依序是原有事件、補的 `tool/result`、`turn/end {interrupted}`、
   * `session/end-seed`；不變量不報；再接一次不重補。拿掉寫回那一步，這一條會紅。
   */
  it('當在工具呼叫中：補結與 turn/end interrupted 寫在 end-seed 前面，再接一次不重補', async () => {
    const runDir = await firstRun();
    const logPath = logOf(runDir);
    const before = await readLog(runDir);
    const next = before.length;
    const tail = [
      { type: 'turn/start', data: { kind: 'message', text: '寫個檔' } },
      { type: 'tool/call', data: { callId: 'dead-1', name: 'write_file', arguments: '{}' } },
    ].map((event, index) => ({ ...event, seq: next + index, time: 1 }));
    await appendFile(logPath, `${tail.map((event) => JSON.stringify(event)).join('\n')}\n`);

    const { stderr } = await cli(['--workspace', workspace, '--resume', runDir]);
    expect(stderr).not.toContain('[不變量]');
    const once = await readLog(runDir);
    expect(once.map((event) => event.seq)).toEqual(once.map((_, index) => index));
    expect(once.slice(next + 2, next + 5).map((event) => event.type)).toEqual([
      'tool/result',
      'turn/end',
      'session/end-seed',
    ]);
    expect(once[next + 2]).toMatchObject({
      data: { callId: 'dead-1', isError: true, error: { code: 'TOOL_OUTCOME_UNKNOWN' } },
    });
    expect(once[next + 3]).toMatchObject({ data: { reason: { kind: 'interrupted' } } });

    await cli(['--workspace', workspace, '--resume', runDir]);
    const twice = await readLog(runDir);
    expect(
      twice.filter(
        (event) => event.type === 'turn/end' && event.data.reason?.kind === 'interrupted',
      ),
    ).toHaveLength(1);
  });

  /** 回覆要了兩個工具、只有第一個記了 `tool/call`，模型呼叫還開著——當掉的常態形狀。 */
  const midBatchTail = (next: number) =>
    [
      { type: 'turn/start', data: { kind: 'message', text: '做兩件事' } },
      { type: 'model/start', data: {} },
      {
        type: 'assistant/message',
        data: {
          modelCall: next + 1,
          message: toLoggedMessage(
            new AIMessage({
              content: '我來',
              tool_calls: [
                { id: 'dead-1', name: 'write_file', args: {}, type: 'tool_call' },
                { id: 'dead-2', name: 'read_file', args: {}, type: 'tool_call' },
              ],
            }),
          ),
        },
      },
      { type: 'tool/call', data: { callId: 'dead-1', name: 'write_file', arguments: '{}' } },
    ].map((event, index) => ({ ...event, seq: next + index, time: 1 }));

  /**
   * 三種殘局一次補齊（[#721](https://github.com/DemianLi/nexus-agent/issues/721)）：記過 `tool/call` 的「結果不明」、
   * 回覆裡要了卻沒記到 `tool/call` 的「還沒開始」、沒結尾的 `model/start`。順序是結果、`model/end`、`turn/end`，都在 `end-seed` 前面；
   * 不變量不報（「還沒開始」的結果沒有前面的 `tool/call`，明文放行）；再接一次不重補。
   */
  it('當在一批工具中間：結果不明、還沒開始、model/end 與 turn/end 依序補齊，再接一次不重補', async () => {
    const runDir = await firstRun();
    const logPath = logOf(runDir);
    const next = (await readLog(runDir)).length;
    await appendFile(
      logPath,
      `${midBatchTail(next)
        .map((event) => JSON.stringify(event))
        .join('\n')}\n`,
    );

    const { stderr } = await cli(['--workspace', workspace, '--resume', runDir]);
    expect(stderr).not.toContain('[不變量]');
    const once = await readLog(runDir);
    expect(once.map((event) => event.seq)).toEqual(once.map((_, index) => index));
    expect(once.slice(next + 4, next + 8).map((event) => event.type)).toEqual([
      'tool/result',
      'tool/result',
      'model/end',
      'turn/end',
    ]);
    expect(once[next + 4]).toMatchObject({
      data: { callId: 'dead-1', error: { code: 'TOOL_OUTCOME_UNKNOWN' } },
    });
    expect(once[next + 5]).toMatchObject({
      data: { callId: 'dead-2', error: { code: 'TOOL_NOT_STARTED' } },
    });
    expect(once[next + 6]).toMatchObject({ data: { modelCall: next + 1, outcome: 'error' } });
    expect(once[next + 8]).toMatchObject({ type: 'session/end-seed' });

    await cli(['--workspace', workspace, '--resume', runDir]);
    const twice = await readLog(runDir);
    expect(
      twice.filter(
        (event) => event.type === 'turn/end' && event.data.reason?.kind === 'interrupted',
      ),
    ).toHaveLength(1);
    expect(
      twice.filter((event) => event.type === 'tool/result' && event.data.isError),
    ).toHaveLength(2);
  });

  /**
   * 舊檔的形狀：補寫還不存在的版本留下「開著的輪＋`session/end-seed`」，之後沒有新輪就停了。
   */
  it('舊檔「開著的輪＋end-seed」：補結接在 end-seed 後面，不報違規，再接不重補', async () => {
    const runDir = await firstRun();
    const logPath = logOf(runDir);
    const next = (await readLog(runDir)).length;
    const tail = [
      ...midBatchTail(next),
      { type: 'session/end-seed', data: {}, seq: next + 4, time: 1 },
    ];
    await appendFile(logPath, `${tail.map((event) => JSON.stringify(event)).join('\n')}\n`);

    const { stderr } = await cli(['--workspace', workspace, '--resume', runDir]);
    expect(stderr).not.toContain('[不變量]');
    const once = await readLog(runDir);
    expect(once.map((event) => event.seq)).toEqual(once.map((_, index) => index));
    expect(once.slice(next + 4, next + 9).map((event) => event.type)).toEqual([
      'session/end-seed',
      'tool/result',
      'tool/result',
      'model/end',
      'turn/end',
    ]);

    await cli(['--workspace', workspace, '--resume', runDir]);
    const twice = await readLog(runDir);
    expect(
      twice.filter(
        (event) => event.type === 'turn/end' && event.data.reason?.kind === 'interrupted',
      ),
    ).toHaveLength(1);
  });
});

/**
 * 日誌裡的模式名認不得（[#699](https://github.com/DemianLi/nexus-agent/issues/699)）。
 *
 * 讀回時不擋——jsonl store 不看酬載，`recordedSandboxMode` 原樣交出去——所以接得回來；
 * 對它的回應是 sandbox-policy 的配套入口在重播時報違規，CLI 印成 `[不變量]` 走 stderr。
 */
describe('認不得的沙箱模式', () => {
  it('最後一顆 `sandbox/mode` 被改成 bogus：接得回來，stderr 報出帶 bogus 的違規', async () => {
    const runDir = await firstRun();
    const logPath = logOf(runDir);
    // 逐行改，只動最後一顆 `sandbox/mode` 的 `data.mode`：`/permission read-only` 的 `command/run`
    // 參數裡也有 `read-only`，前面還有一顆起始值，整份字串取代會一起改到。
    const events = await readLog(runDir);
    const last = events.findLastIndex((event) => event.type === 'sandbox/mode');
    expect(events[last]).toMatchObject({ data: { mode: 'read-only' } });
    const rewritten = events.map((event, index) =>
      index === last ? { ...event, data: { mode: 'bogus' } } : event,
    );
    const { headerLine } = await splitGeneration(runDir);
    await writeFile(
      logPath,
      `${[headerLine, ...rewritten.map((event) => JSON.stringify(event))].join('\n')}\n`,
    );

    const { stdout, stderr } = await cli(['--workspace', workspace, '--resume', runDir]);

    // 前提：真的是從日誌接回來的那一格，不是預設。
    expect(stdout).toContain('起始 mode: bogus');
    expect(stderr).toContain('[不變量] invariant violated by "@nexus/plugin-sandbox-policy"');
    expect(stderr).toContain(`seq ${String(last)}`);
    expect(stderr).toContain('"bogus"');
  });
});

describe('讀不了的時候在什麼都還沒起來之前就講', () => {
  // #1508：壞行之後**有收尾**才是壞檔（落在已收尾的輪中間）；沒有收尾的壞行是當機的尾巴，續接時丟掉。
  // 這兩條的日誌只有命令、沒有輪，所以壞行之後補一顆完整的 `turn/end` 才站得住「壞檔」。
  const CLOSER = `${JSON.stringify({ type: 'turn/end', seq: 999, time: 1, data: { reason: { kind: 'done' } } })}\n`;

  // 世代檔的 lines[0] 是 header 行，事件從 lines[1] 起：seq 1 在 lines[2]。訊息裡的行號照檔算（header 行是第 1 行）。
  it('中段一行壞了、之後有收尾：是壞檔', async () => {
    const runDir = await firstRun();
    const logPath = logOf(runDir);
    const lines = (await readFile(logPath, 'utf8')).split('\n');
    lines[2] = '這不是 JSON';
    await writeFile(logPath, lines.join('\n') + CLOSER);
    await expect(cli(['--resume', runDir])).rejects.toThrow(/存檔壞了：第 3 行不是 JSON/);
  });

  it('缺號、之後有收尾：是壞檔，不是當掉', async () => {
    const runDir = await firstRun();
    const logPath = logOf(runDir);
    const lines = (await readFile(logPath, 'utf8')).split('\n').filter((line) => line !== '');
    await writeFile(logPath, `${[lines[0], lines[1], ...lines.slice(3)].join('\n')}\n${CLOSER}`);
    await expect(cli(['--resume', runDir])).rejects.toThrow(/缺號或重號/);
  });

  it('壞行之後沒有收尾：是當機的尾巴，`--resume` 照樣接得回來', async () => {
    const runDir = await firstRun();
    const logPath = logOf(runDir);
    const lines = (await readFile(logPath, 'utf8')).split('\n');
    lines[2] = '這不是 JSON';
    await writeFile(logPath, lines.join('\n'));
    await expect(cli(['--resume', runDir])).resolves.toBeDefined();
  });

  it('版本比這一版新：不是壞的，是讀不懂', async () => {
    const runDir = await firstRun();
    await plantNewerGeneration(runDir);
    await expect(cli(['--resume', runDir])).rejects.toThrow(/檔案沒有壞，是比這一版新/);
  });

  // #1559 N0646：錯誤訊息本身不帶路徑，CLI 的終端機是本機使用者自己的，所以另印一行。
  it('版本比這一版新：終端機印出原始日誌在哪裡', async () => {
    const runDir = await firstRun();
    const log = await plantNewerGeneration(runDir);
    const { printer, stderr } = recorder();
    const input = new PassThrough();
    input.end('/exit\n');
    await expect(
      runCli({ argv: ['--resume', runDir], input, output: new PassThrough(), printer }),
    ).rejects.toThrow(/檔案沒有壞，是比這一版新/);
    expect(stderr()).toContain(log);
  });

  it('那個目錄裡沒有這份會話', async () => {
    await expect(cli(['--resume', logs])).rejects.toThrow(/裡沒有會話 "cli"/);
  });
});

/**
 * 寫租約的端到端那一半（鎖本身的行為在 `session-lease.test.ts`）：CLI 撞上別人握著時在
 * 什麼都還沒起來之前就講，而且自己拋錯時不把鎖留在手上。
 */
describe('寫租約', () => {
  it('另一個把手握著：擋下、檔案沒被動；它放了之後接得回來', async () => {
    const runDir = await firstRun();
    const holder = await openJsonlSessionStore({ directory: runDir }).resume('cli');
    const log = logOf(runDir);
    const before = await readFile(log, 'utf8');

    await expect(cli(['--workspace', workspace, '--resume', runDir])).rejects.toThrow(
      SessionAlreadyOwnedError,
    );
    expect(await readFile(log, 'utf8')).toBe(before);

    await holder.stored.close();
    await cli(['--workspace', workspace, '--resume', runDir]);
  });

  /**
   * 續接在讀之前就拿了租約，要到日誌掛上之後才有人收。中間拋錯的話 CLI 行程退出、kernel
   * 會放——但同一個行程裡緊接著再接一次，就會撞上自己沒放的鎖。
   */
  it('續接之後、日誌掛上之前拋錯：鎖放掉了，同一個行程馬上再接一次接得回來', async () => {
    const runDir = await firstRun();
    await expect(cli(['--resume', runDir])).rejects.toThrow(/--resume 要配 --workspace/);
    const { stdout } = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PERMISSION_COMMAND_NAME}\n/exit\n`,
    );
    expect(stdout).toContain('read-only');
  });
});

/**
 * 擋下的兩條都要斷言**檔案一個位元組都沒動**——擋在讀回之後、第一次寫之前，才是「什麼都
 * 還沒起來」；晚一步的話 `session/end-seed` 已經寫進一份不屬於這個目錄的日誌。
 */
describe('屬於哪個目錄', () => {
  /** run 目錄裡只有 root 那一份：回它的日誌檔。header 經 `session-files.fixture.ts` 讀、改。 */
  async function rootFiles(runDir: string) {
    const sessions = await sessionsUnder(runDir);
    expect(sessions).toHaveLength(1);
    return { log: sessions[0]!.logPath };
  }

  it('換了目錄：擋下，訊息帶兩個目錄，檔案沒被動', async () => {
    const runDir = await firstRun();
    const { log } = await rootFiles(runDir);
    // 前提：header 記的就是這個行程的目錄，不然下面那一條「換了」證不了什麼。
    expect((await sessionHeaderOf(runDir, 'cli')).header.cwd).toBe(process.cwd());
    const before = await readFile(log, 'utf8');

    await expect(
      cli(['--workspace', workspace, '--resume', runDir], '/exit\n', workspace),
    ).rejects.toThrow(`屬於 ${process.cwd()}，不是 ${workspace}`);
    expect(await readFile(log, 'utf8')).toBe(before);
    // 擋下的時候續接那把租約已經拿了——比對要在清理的 try 裡面，同一個行程回到對的目錄
    // 馬上再接一次才接得回來。
    await cli(['--workspace', workspace, '--resume', runDir]);
  });

  it('header 沒記 cwd：一樣擋下，不猜', async () => {
    const runDir = await firstRun();
    const { log } = await rootFiles(runDir);
    await rewriteSessionHeader(runDir, 'cli', ({ cwd: _dropped, ...rest }) => rest);
    const before = await readFile(log, 'utf8');

    await expect(cli(['--workspace', workspace, '--resume', runDir])).rejects.toThrow(
      /沒記下它屬於哪個目錄/,
    );
    expect(await readFile(log, 'utf8')).toBe(before);
  });

  /**
   * **目錄先認，沙箱那道後判。** 換了目錄又沒給 `--workspace` 時兩道都會響，講的要是目錄：
   * 目錄不對的話，日誌裡記的模式是哪一格都不該拿來判，「要配 --workspace」是一句誤導的指示。
   */
  it('換了目錄又沒給 `--workspace`：講的是目錄，不是 `--workspace`', async () => {
    const runDir = await firstRun();
    await expect(cli(['--resume', runDir], '/exit\n', workspace)).rejects.toThrow(
      ResumeCwdConflictError,
    );
  });

  /** 對照：明著給同一個目錄接得回來——證明上面那條擋的是目錄，不是「給了 cwd」這件事。 */
  it('對照：同一個目錄明著給，接得回來', async () => {
    const runDir = await firstRun();
    const { stdout } = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PERMISSION_COMMAND_NAME}\n/exit\n`,
      process.cwd(),
    );
    expect(stdout).toContain('read-only');
  });
});

/**
 * 跑在哪個工作區底下（[#504](https://github.com/DemianLi/nexus-agent/issues/504)）。
 *
 * **`cwd` 那一格分不出這件事**：`--workspace` 照 cwd 解析，所以下面每一條都站在**同一個
 * `process.cwd()`**——上面那個 describe 的守衛全程放行，紅起來的只可能是這一道。
 *
 * 這一格跟 `cwd` 的處置**相反**：沒記就放行。13 以前寫的日誌每一份都缺它，照那一格的
 * 「沒記也拒」會讓 13 出貨那天每一份舊日誌永久接不回來，包含接回同一個工作區那些完全正確的。
 */
describe('屬於哪個工作區', () => {
  /** run 目錄裡只有 root 那一份：回它的日誌檔。header 經 `session-files.fixture.ts` 讀、改。 */
  async function rootFiles(runDir: string) {
    const sessions = await sessionsUnder(runDir);
    expect(sessions).toHaveLength(1);
    return { log: sessions[0]!.logPath };
  }

  it('換了 `--workspace`：擋下，訊息帶兩個根，檔案沒被動', async () => {
    const runDir = await firstRun();
    const { log } = await rootFiles(runDir);
    // 前提：header 真的記了那一格，而且記的就是第一次跑的那個根。沒有這一條，下面那句
    // 「換了」證不了東西——一份沒記的日誌照設計是放行的。
    expect((await sessionHeaderOf(runDir, 'cli')).header.workspaceRoot).toBe(workspace);
    const before = await readFile(log, 'utf8');
    const other = await mkdtemp(join(tmpdir(), 'nexus-resume-ws2-'));

    try {
      await expect(cli(['--workspace', other, '--resume', runDir])).rejects.toThrow(
        `跑在工作區 ${workspace} 底下，不是 ${other}`,
      );
      expect(await readFile(log, 'utf8')).toBe(before);
      // 擋下的時候續接那把租約已經拿了——回到對的根馬上再接一次才接得回來。
      await cli(['--workspace', workspace, '--resume', runDir]);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  /** 對照：同一個根接得回來——證明上面那條擋的是根，不是「給了 `--workspace`」這件事。 */
  it('對照：同一個 `--workspace`，接得回來', async () => {
    const runDir = await firstRun();
    const { stdout } = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PERMISSION_COMMAND_NAME}\n/exit\n`,
    );
    expect(stdout).toContain('read-only');
  });

  /**
   * **跟 `cwd` 那一格相反的那一條，而且它是這張卡最容易被做錯的地方。** 照抄
   * `assertSameCwd` 的「沒記也拒」會讓格式 13 出貨那天，每一份跑在工作區底下的舊日誌
   * 永久接不回來。
   */
  it('header 沒記那一格（13 以前的日誌）：放行', async () => {
    const runDir = await firstRun();
    await rootFiles(runDir);
    await rewriteSessionHeader(runDir, 'cli', ({ workspaceRoot: dropped, ...rest }) => {
      // 前提：拿掉的是一個真的在的東西。
      expect(dropped).toBe(workspace);
      return rest;
    });

    const { stdout } = await cli(
      ['--workspace', workspace, '--resume', runDir],
      `/${PERMISSION_COMMAND_NAME}\n/exit\n`,
    );
    expect(stdout).toContain('read-only');
  });

  /**
   * **目錄先認，工作區後判。** 兩邊都換的時候講的要是目錄：目錄不對的話，日誌裡記的是
   * 哪一格都不該拿來判，「用 --workspace X 再接」是一句誤導的指示——那個 X 在另一個目錄底下。
   */
  it('目錄與工作區同時換掉：講的是目錄', async () => {
    const runDir = await firstRun();
    const other = await mkdtemp(join(tmpdir(), 'nexus-resume-ws2-'));
    try {
      await expect(
        cli(['--workspace', other, '--resume', runDir], '/exit\n', workspace),
      ).rejects.toThrow(ResumeCwdConflictError);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  /**
   * 四格表剩下的那兩格，與畸形值。
   *
   * **第二格（記了、這一次沒給 `--workspace`）今天走不到產品路徑**：給了 `--workspace`
   * 就一定掛 sandbox-policy，而它 `attach` 當場把起始值釘進日誌（`sandbox-mode.ts`），所以
   * 「日誌有 `workspaceRoot` 卻沒有 `sandbox/mode`」只有在那顆 plugin 被一份 patch 關掉時
   * 才長得出來——`--resume` 那條沙箱檢查會先攔住其餘每一種。所以這一格在函式上量。
   *
   * 畸形值同理：`parseHeader` 對這一格是直接 cast（`cwd` 今天也一樣），磁碟上放什麼都進得來。
   */
  describe('四格表與畸形值', () => {
    function check(stored: unknown, requested: string | undefined) {
      return () =>
        assertSameWorkspaceRoot('--resume', 's', { workspaceRoot: stored } as never, requested);
    }

    it('記了、這一次沒給 `--workspace`：放行', () => {
      expect(check('/A', undefined)).not.toThrow();
    });

    it('記了、這一次一樣：放行', () => {
      expect(check('/A', '/A')).not.toThrow();
    });

    it('畸形值一律 fail-closed：只有 `undefined` 走得到放行', () => {
      for (const bad of [42, null, '', {}, false]) {
        expect(check(bad, '/A')).toThrow(ResumeWorkspaceConflictError);
      }
      expect(check(undefined, '/A')).not.toThrow();
    });
  });
});

describe('旗標', () => {
  it('不配 `--sandbox`：兩個來源不管誰贏，另一個都是靜靜被丟掉', () => {
    expect(() =>
      parseCliArgs(['--resume', 'x', '--workspace', 'w', '--sandbox', 'read-only']),
    ).toThrow(/--resume 不能配 --sandbox/);
    // 沒配 `--workspace` 時也先講這一條，而不是「--sandbox 要配 --workspace」。
    expect(() => parseCliArgs(['--resume', 'x', '--sandbox', 'read-only'])).toThrow(
      /--resume 不能配 --sandbox/,
    );
  });

  it('不配 `--session-log`：續接就寫回那個目錄', () => {
    expect(() => parseCliArgs(['--resume', 'x', '--session-log', 'y'])).toThrow(
      /--resume 不能配 --session-log/,
    );
  });

  it('要給一個目錄', () => {
    expect(() => parseCliArgs(['--resume', ' '])).toThrow(/--resume 要給一個 run 目錄/);
  });

  it('上一次有 `--workspace`，這一次沒給：接回來的模式會靜靜蒸發，所以擋下', async () => {
    const runDir = await firstRun();
    await expect(cli(['--resume', runDir])).rejects.toThrow(
      /--resume 要配 --workspace：.*沙箱模式 read-only/,
    );
  });

  it('不能在 `--workspace` 底下：續接之後新事件寫回那個目錄', async () => {
    await expect(
      cli(['--workspace', workspace, '--resume', join(workspace, 'logs')]),
    ).rejects.toThrow(/--resume 不能在 --workspace 底下/);
  });
});
