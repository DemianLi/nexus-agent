import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPlugins, runApprovalGate, SessionRegistry } from '@nexus/core';
import type { NexusPlugin, PreToolDecision, SessionEvent } from '@nexus/core';
import type { FsLookupService } from '@nexus/fs';
import { PairClient } from '@nexus/host-bridge';
import { AGENT_INSTRUCTIONS_MIDDLEWARE_NAME } from '@nexus/plugin-agent-instructions';
import { ASK_USER_QUESTION_TOOL_NAME, DELEGATED_CALLER_MESSAGE } from '@nexus/plugin-ask-user';
import { publicToolName } from '@nexus/plugin-mcp';
import { PRESENT_TOOL_NAME } from '@nexus/plugin-present';
import { DEFAULT_SKILLS_SOURCE } from '@nexus/plugin-skills';
import { SUBMIT_RECORD_TOOL_NAME } from '@nexus/plugin-submit-record';
import { SKILL_INVOCATION_LISTENER_NAME } from '@nexus/plugin-skills/invocation';
import { TIME_CONTEXT_MARKER, TIME_CONTEXT_MIDDLEWARE_NAME } from '@nexus/plugin-time-context';
import { TODO_TOOL_NAME } from '@nexus/plugin-todo';
import { tokenMeterUnit } from '@nexus/plugin-token-meter';
import { requestSnapshotsUnit, trajectoryUnit } from '@nexus/plugin-trajectory';
import {
  answerResponse,
  emptyConversation,
  isApprovalPending,
  isQuestionPending,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { ConversationState, Event, ToolEntry } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { createLeafRoot } from './leaf-root.js';
import type { NexusAssembly } from './cordis-root.js';
import type { LeafRoot } from './leaf-root.js';
import type { LeafTreeOptions } from './leaf-tree.js';
import { foldTurn, shippedPlugins, withScriptedModel } from './fixtures.js';
import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { denials, EVENTS_ID, EVENTS_TOOL, EVENTS_VETO, trail } from './kernel-events.fixture.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import {
  HOST_USES_COMMAND,
  HOST_USES_ID,
  HOST_USES_PROJECTION,
  HOST_USES_SKILL_SOURCE,
} from './kernel-host-uses.fixture.js';
import { OPTIONAL_DURABILITY_ID } from './kernel-optional-durability.fixture.js';
import { listenerExpiryScenarios } from './kernel-listener-expiry.testkit.js';
import { listenerReconfigureScenarios } from './kernel-listener-reconfigure.testkit.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import {
  handles as greeterHandles,
  SERVICE_CONSUMER_ID,
} from './kernel-service-consumer.fixture.js';
import {
  GREETER_SERVICE,
  HOST_READ_SERVICE,
  SERVICE_PROVIDER_ID,
} from './kernel-service-provider.fixture.js';
import type { Greeter } from './kernel-service-provider.fixture.js';
import { SERVICE_RIVAL_ID } from './kernel-service-rival.fixture.js';
import {
  records,
  THREAD_PROBE_HIDDEN,
  THREAD_PROBE_SECTION,
  THREAD_PROBE_SERVICES,
  THREAD_PROBE_TOOL,
  THREAD_PROBE_WARNING,
  THREAD_SOURCE_ID,
} from './kernel-thread-source.fixture.js';
import {
  gateCalls,
  gateNexts,
  TOOL_GATE_ID,
  TOOL_GATE_REASON,
} from './kernel-tool-gate.fixture.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { toAgentInvocation } from './messages.js';
import { loadPluginConfig } from './plugin-config.js';
import type { ScriptedChatModel, ScriptedTurn } from './scripted-model.js';
import { settledSessionEvents } from './session-files.fixture.js';

const QUESTIONS = [
  { id: 'name', question: '訪客姓名？', header: '姓名' },
  { id: 'day', question: '哪一天？', options: [{ label: '週一' }, { label: '週二' }] },
];
const WORKSPACE_FILE = 'report.md';
const AGENTS_TEXT = '內核整合測試的工作區規矩。';
const MEMORY_TEXT = '內核整合測試的工作區記憶。';
const MEMORY_CONFIG = { sources: ['/shared/MEMORY.md'] };
const SKILL_NAME = 'deploy';
const SKILL_BODY = '內核整合測試的部署步驟。';
const SKILL_FILES = {
  [`skills/${SKILL_NAME}/SKILL.md`]: `---\nname: ${SKILL_NAME}\ndescription: 部署\n---\n\n${SKILL_BODY}\n`,
};

const MCP_TOOL = publicToolName('srv', 'fetch_release_note');
const MCP_CONFIG = {
  serverName: 'srv',
  failOnStartupError: true,
  connection: {
    transport: 'stdio',
    command: process.execPath,
    args: [
      '--import',
      import.meta.resolve('tsx'),
      fileURLToPath(
        new URL('../../../packages/nexus-plugin-mcp/src/fixture-server.ts', import.meta.url),
      ),
    ],
  },
};

interface Turn {
  readonly state: ConversationState;
}

interface CallContext {
  readonly paired: Paired;
  say(text: string): Promise<Turn>;
  logText(needle: string): Promise<string>;
}

interface RosterEntry {
  readonly id: string;
  readonly listRow?: string;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly tool?: string;
  readonly resultListeners?: number;
  readonly gates?: number;
  readonly preStep?: string;
  readonly companions?: readonly string[];
  readonly projections?: readonly string[];
  readonly skillSources?: readonly string[];
  readonly memorySources?: readonly string[];
  readonly turns: readonly ScriptedTurn[];
  readonly workspace?: Readonly<Record<string, string>>;
  call(context: CallContext): Promise<void>;
}

async function projectionKeys(paired: Paired): Promise<string[]> {
  const page = await paired.client.threadHistory(paired.thread);
  if (page.kind !== 'ok') throw new Error(`歷史沒拿到：${page.kind}`);
  return page.result.events.flatMap((frame) => {
    const data = frame.params.data as { payload?: { key?: string } } | null;
    return data?.payload?.key === undefined ? [] : [data.payload.key];
  });
}

async function approveAndFinish(
  paired: Paired,
  text: string,
  tool: string,
): Promise<ToolEntry | undefined> {
  const events = await paired.client.openEvents(paired.thread);
  await paired.client.runStart(paired.thread, text);
  let state: ConversationState = emptyConversation();
  const status = (): ConversationState['status'] => state.status;
  const next = async (): Promise<void> => {
    const step = await events.next();
    if (step.done === true) throw new Error('下行在核准收完之前就斷了');
    state = reduceConversation(state, step.value);
  };
  while (status() !== 'awaiting-input') await next();
  const approval = state.pendings.find(isApprovalPending);
  if (approval === undefined) {
    throw new Error(`掛著的不是核准卡：${JSON.stringify(state.pendings)}`);
  }
  expect(approval.actions.map((action) => action.name)).toEqual([tool]);
  await paired.client.inputRespond(paired.thread, {
    namespace: [...approval.namespace],
    interrupt_id: approval.interruptId,
    response: uniformDecisions(approval, 'approve'),
  });
  while (!(status() === 'idle' && JSON.stringify(state.entries).includes('收工。'))) await next();
  await events.return?.(undefined);
  return state.entries.find(
    (entry): entry is ToolEntry => entry.kind === 'tool' && entry.name === tool,
  );
}

const ROSTER: readonly RosterEntry[] = [
  {
    id: 'echo',
    tool: 'echo',
    listRow: '- id: echo\n  disabled: false\n',
    turns: [
      { content: '叫 echo', toolCalls: [{ name: 'echo', args: { message: '經內核' } }] },
      { content: '完成' },
    ],
    async call({ say }) {
      const { state } = await say('說點什麼');
      const card = state.entries.find(
        (entry): entry is ToolEntry => entry.kind === 'tool' && entry.name === 'echo',
      );
      expect(card?.status).toBe('done');
      expect(card?.text).toBe('回聲：經內核');
    },
  },
  {
    id: 'submit-record',
    tool: SUBMIT_RECORD_TOOL_NAME,
    listRow: '- id: submit-record\n  disabled: false\n',
    gates: 1,
    turns: [
      {
        content: '送出去。',
        toolCalls: [
          {
            name: SUBMIT_RECORD_TOOL_NAME,
            args: { file_path: '/visitors.csv', record: { 姓名: '阿明' } },
          },
        ],
      },
      { content: '收工。' },
    ],
    async call({ paired }) {
      const card = await approveAndFinish(paired, '幫我登記一位訪客', SUBMIT_RECORD_TOOL_NAME);
      expect(card?.text).toBe('已經寫進 "/visitors.csv"：阿明');
    },
  },
  {
    id: 'mcp',
    config: MCP_CONFIG,
    // `allow`：沒連上的那一台先登記了核准規則，照預設的 `ask` 會停在問人，走不到「沒有這個工具」。
    listRow: `- insert:\n    - id: mcp\n      name: '@nexus/plugin-mcp'\n      config: ${JSON.stringify({ ...MCP_CONFIG, approval: { default: 'allow' }, failOnStartupError: false })}\n`,
    turns: [
      { content: '查一下', toolCalls: [{ name: MCP_TOOL, args: { topic: 'kernel' } }] },
      { content: '收工。' },
    ],
    // 這組成對執行沒有宿主（組合行程沒帶 --host-socket）。組合模式的 MCP 只經宿主連（#2699），所以這一列在內核照樣 Active，
    // thread 組裝時連不上、工具不在，錯誤講明是沒有宿主；有宿主的那一條由 per-thread.integration.composition.test.ts 的組合模式測試管。
    async call({ paired, say }) {
      const { state } = await say('查發行說明');
      const card = state.entries.find(
        (entry): entry is ToolEntry => entry.kind === 'tool' && entry.name === MCP_TOOL,
      );
      expect(card?.status).toBe('failed');
      expect(paired.leafLog()).toContain('沒帶 --host-socket');
    },
  },
  {
    id: 'ask-user',
    tool: ASK_USER_QUESTION_TOOL_NAME,
    turns: [
      {
        content: '我先問一下。',
        toolCalls: [{ name: ASK_USER_QUESTION_TOOL_NAME, args: { questions: QUESTIONS } }],
      },
      { content: '收工。' },
    ],
    async call({ paired }) {
      const events = await paired.client.openEvents(paired.thread);
      await paired.client.runStart(paired.thread, '幫我登記一位訪客');
      let state: ConversationState = emptyConversation();
      const settled = (): boolean =>
        state.status === 'idle' &&
        state.entries.filter((entry) => entry.kind === 'ai' && !entry.streaming).length >= 2;
      const awaiting = (): boolean => state.status === 'awaiting-input';
      const next = async (): Promise<Event> => {
        const step = await events.next();
        if (step.done === true) throw new Error('下行在問答收完之前就斷了');
        state = reduceConversation(state, step.value);
        return step.value;
      };
      while (!awaiting()) await next();
      const pending = state.pendings[0];
      if (pending === undefined || !isQuestionPending(pending)) {
        throw new Error(`掛著的不是問答：${JSON.stringify(pending)}`);
      }
      expect(pending.questions).toEqual(QUESTIONS);
      const answers = [
        { id: 'name', selected: [], custom: '阿明' },
        { id: 'day', selected: ['週二'] },
      ];
      await paired.client.inputRespond(paired.thread, {
        namespace: [...pending.namespace],
        interrupt_id: pending.interruptId,
        response: answerResponse(answers),
      });
      while (!settled()) await next();
      await events.return?.(undefined);
      const card = state.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && entry.name === ASK_USER_QUESTION_TOOL_NAME,
      );
      expect(card?.status).toBe('done');
      expect(JSON.parse(String(card?.text))).toEqual({ answers });
    },
  },
  {
    id: 'agent-instructions',
    preStep: AGENT_INSTRUCTIONS_MIDDLEWARE_NAME,
    turns: [{ content: '好。' }],
    workspace: { 'AGENTS.md': AGENTS_TEXT },
    async call({ say, logText }) {
      await say('照規矩做事');
      expect(await logText(AGENTS_TEXT)).toContain(AGENTS_TEXT);
    },
  },
  {
    id: 'time-context',
    preStep: TIME_CONTEXT_MIDDLEWARE_NAME,
    turns: [{ content: '好。' }],
    async call({ say, logText }) {
      await say('現在幾點');
      expect(await logText(TIME_CONTEXT_MARKER)).toContain(TIME_CONTEXT_MARKER);
    },
  },
  {
    id: 'todo',
    tool: TODO_TOOL_NAME,
    config: { allowParallelInProgress: true },
    turns: [
      {
        content: '先記清單',
        toolCalls: [
          { name: TODO_TOOL_NAME, args: { todos: [{ content: '寫報告', status: 'pending' }] } },
        ],
      },
      { content: '完成' },
    ],
    async call({ say, logText }) {
      const { state } = await say('排一下工作');
      const card = state.entries.find(
        (entry): entry is ToolEntry => entry.kind === 'tool' && entry.name === TODO_TOOL_NAME,
      );
      expect(card?.status).toBe('done');
      expect(card?.text).toBe('Updated todo list: 1 pending, 0 in progress, 0 completed.');
      expect(await logText('寫報告')).toContain('寫報告');
    },
  },
  {
    id: 'present',
    tool: PRESENT_TOOL_NAME,
    resultListeners: 1,
    turns: [
      {
        content: '先寫檔',
        toolCalls: [
          { name: 'write_file', args: { file_path: `/${WORKSPACE_FILE}`, content: '# 報告' } },
        ],
      },
      {
        content: '交付檔案',
        toolCalls: [{ name: PRESENT_TOOL_NAME, args: { files: [{ path: WORKSPACE_FILE }] } }],
      },
      { content: '完成' },
    ],
    workspace: {},
    async call({ say, logText }) {
      const { state } = await say('把報告交給我');
      const card = state.entries.find(
        (entry): entry is ToolEntry => entry.kind === 'tool' && entry.name === PRESENT_TOOL_NAME,
      );
      expect(card?.text, 'present 的結果').toBe(`Presented ${WORKSPACE_FILE}`);
      expect(await logText(`"files":[{"path":"${WORKSPACE_FILE}"}]`)).toContain(
        `"files":[{"path":"${WORKSPACE_FILE}"}]`,
      );
    },
  },
  {
    id: 'memory',
    config: MEMORY_CONFIG,
    listRow: `- insert:\n    - id: memory\n      name: '@nexus/plugin-memory'\n      config: ${JSON.stringify(MEMORY_CONFIG)}\n`,
    memorySources: MEMORY_CONFIG.sources,
    turns: [{ content: '好。' }],
    workspace: { 'MEMORY.md': MEMORY_TEXT },
    async call({ say, logText }) {
      await say('照記憶做事');
      expect(await logText(MEMORY_TEXT)).toContain(MEMORY_TEXT);
    },
  },
  {
    id: 'skills',
    skillSources: [DEFAULT_SKILLS_SOURCE],
    turns: [{ content: '好。' }],
    workspace: SKILL_FILES,
    async call({ paired, say }) {
      await say('你好');
      const listed = await paired.client.skillList(paired.thread);
      expect(JSON.stringify(listed)).toContain(`"name":"${SKILL_NAME}"`);
    },
  },
  {
    id: 'skill-invocation',
    preStep: SKILL_INVOCATION_LISTENER_NAME,
    companions: ['skills'],
    turns: [{ content: '好。' }],
    workspace: SKILL_FILES,
    async call({ say, logText }) {
      await say(`/${SKILL_NAME}`);
      expect(await logText(SKILL_BODY)).toContain(SKILL_BODY);
    },
  },
  {
    id: 'token-meter',
    projections: [tokenMeterUnit.key],
    turns: [{ content: '好。' }],
    async call({ say, paired }) {
      await say('算一下用量');
      expect(await projectionKeys(paired)).toContain(tokenMeterUnit.key);
    },
  },
  {
    id: 'trajectory',
    projections: [trajectoryUnit.key, requestSnapshotsUnit.key],
    turns: [{ content: '好。' }],
    async call({ say, paired }) {
      await say('走一步');
      expect(await projectionKeys(paired)).toEqual(
        expect.arrayContaining([trajectoryUnit.key, requestSnapshotsUnit.key]),
      );
    },
  },
];

async function logTextOf(paired: Paired, needle: string): Promise<string> {
  const textOf = (events: readonly SessionEvent[]): string =>
    events.map((event) => JSON.stringify(event.data)).join('\n');
  return textOf(
    await settledSessionEvents(join(paired.home, 'sessions'), (events) =>
      textOf(events).includes(needle),
    ),
  );
}

const opened: Paired[] = [];
afterEach(async () => {
  for (const one of opened.splice(0)) await one.close();
});

const shippedRows = ROSTER.filter((entry) => entry.listRow === undefined);

const disabledExcept = (id: string): string =>
  shippedRows
    .filter(
      (entry) =>
        entry.id !== id && !ROSTER.find((one) => one.id === id)?.companions?.includes(entry.id),
    )
    .map((entry) => `- id: ${entry.id}\n  disabled: true\n`)
    .join('');

describe.skipIf(BIN === undefined)(
  '各批共用：掛上、呼叫（真的組合行程加真的對話行程，#3459）',
  { timeout: 60_000 },
  () => {
    it.each(ROSTER.map((entry) => [entry.id, entry] as const))(
      '%s：一輪腳本對話呼叫到它，內核判 Active',
      async (_id, entry) => {
        const workspace =
          entry.workspace === undefined ? undefined : mkdtempSync(join(tmpdir(), 'nkw-'));
        try {
          if (workspace !== undefined) {
            chmodSync(workspace, 0o700);
            for (const [path, text] of Object.entries(entry.workspace ?? {})) {
              mkdirSync(dirname(join(workspace, path)), { recursive: true });
              writeFileSync(join(workspace, path), text);
            }
          }
          const paired = await startPaired({
            turns: entry.turns,
            extraRows: `${disabledExcept(entry.id)}${entry.listRow ?? ''}`,
            ...(workspace !== undefined && { serveArgs: ['--workspace', workspace] }),
          });
          opened.push(paired);
          const context: CallContext = {
            paired,
            say: async (text) => {
              const events = await paired.client.openEvents(paired.thread);
              await paired.client.runStart(paired.thread, text);
              const state = await foldTurn(events);
              await events.return?.(undefined);
              return { state };
            },
            logText: (needle) => logTextOf(paired, needle),
          };
          await entry.call(context);
          await until(
            `${entry.id} 在內核判 Active`,
            () => paired.compositionLog().includes(`內核：${entry.id} Loading → Active`),
            () => `${paired.compositionLog()}\n${paired.leafLog()}`,
          );
          expect(paired.compositionLog()).not.toMatch(
            new RegExp(`${entry.id}.*(Failed|ApplyFailed)`),
          );
        } finally {
          if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true });
        }
      },
    );

    it('清單掛兩台 MCP server：兩個 MCP 列都送進內核、各自判 Active，葉子不拒收（#3891）', async () => {
      const mcpRow = (id: string, serverName: string): string =>
        `    - id: ${id}\n      name: '@nexus/plugin-mcp'\n      config: ${JSON.stringify({ ...MCP_CONFIG, serverName, failOnStartupError: false })}\n`;
      const paired = await startPaired({
        turns: [{ content: '好。' }],
        extraRows: `${disabledExcept('mcp')}- insert:\n${mcpRow('mcp', 'srv')}${mcpRow('mcp-crm', 'crm')}`,
      });
      opened.push(paired);
      const events = await paired.client.openEvents(paired.thread);
      await paired.client.runStart(paired.thread, '你好');
      await foldTurn(events);
      await events.return?.(undefined);
      for (const id of ['mcp', 'mcp-crm']) {
        await until(
          `${id} 在內核判 Active`,
          () => paired.compositionLog().includes(`內核：${id} Loading → Active`),
          () => `${paired.compositionLog()}\n${paired.leafLog()}`,
        );
      }
      expect(paired.leafLog()).not.toContain('v2 的列 id 要等於插件 id');
      expect(paired.compositionLog()).not.toMatch(/mcp.*(Failed|ApplyFailed)/u);
    });

    const strictMcpRow = (id: string): string =>
      `    - id: ${id}\n      name: '@nexus/plugin-mcp'\n      config: ${JSON.stringify(MCP_CONFIG)}\n`;

    it('failOnStartupError 開著的 mcp 列 server 起不來：掉那一列、講明原因，對話照開，別列的工具與把關都在（#4401）', async () => {
      // 沒有宿主，組合模式的 MCP 一定起不來（同 ROSTER 的 mcp 那一段）。
      const paired = await startPaired({
        turns: [
          { content: '叫 echo', toolCalls: [{ name: 'echo', args: { message: '還在' } }] },
          { content: '查一下', toolCalls: [{ name: MCP_TOOL, args: { topic: 'kernel' } }] },
          { content: '完成' },
          {
            content: '送出去。',
            toolCalls: [
              {
                name: SUBMIT_RECORD_TOOL_NAME,
                args: { file_path: '/visitors.csv', record: { 姓名: '阿明' } },
              },
            ],
          },
          { content: '收工。' },
        ],
        extraRows:
          `${disabledExcept('mcp')}- id: echo\n  disabled: false\n- id: submit-record\n  disabled: false\n` +
          `- insert:\n${strictMcpRow('mcp')}`,
      });
      opened.push(paired);
      const events = await paired.client.openEvents(paired.thread);
      await paired.client.runStart(paired.thread, '兩個都叫');
      const state = await foldTurn(events);
      await events.return?.(undefined);
      const cards = state.entries.filter((entry): entry is ToolEntry => entry.kind === 'tool');
      expect(cards.find((card) => card.name === 'echo')?.text).toBe('回聲：還在');
      expect(cards.find((card) => card.name === MCP_TOOL)?.status, '掉了的那一列沒有工具').toBe(
        'failed',
      );
      // 別列的把關還在：submit-record 照樣先問人。
      const card = await approveAndFinish(paired, '幫我登記一位訪客', SUBMIT_RECORD_TOOL_NAME);
      expect(card?.text).toBe('已經寫進 "/visitors.csv"：阿明');
      const log = paired.leafLog();
      expect(log).toMatch(/這一條沒掛上：mcp（@nexus\/plugin-mcp）.*沒帶 --host-socket/u);
      expect(log).not.toContain('不能少掛的條目沒有掛上');
    });

    it('同一個 serverName 掛兩次：不是 server 起不來，對話不開（#4401）', async () => {
      const paired = await startPaired({
        turns: [{ content: '好。' }],
        extraRows: `${disabledExcept('mcp')}- insert:\n${strictMcpRow('mcp').replace('"failOnStartupError":true', '"failOnStartupError":false')}${strictMcpRow('mcp-again')}`,
      });
      opened.push(paired);
      await expect(paired.client.openEvents(paired.thread)).rejects.toThrow('下行被拒');
      expect(paired.leafLog()).toContain('同一個 serverName 不能掛兩次');
      expect(paired.leafLog()).toContain('不能少掛的條目沒有掛上');
    });

    it('工作區預放的檔在 /shared：讀得到、不能直接交付，複製進可寫根才交付得到（#3471）', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'nkw-'));
      try {
        chmodSync(workspace, 0o700);
        writeFileSync(join(workspace, WORKSPACE_FILE), '部署方放的報告');
        const call = (name: string, args: Record<string, unknown>): ScriptedTurn => ({
          content: name,
          toolCalls: [{ name, args }],
        });
        const copySource = `/shared/${WORKSPACE_FILE}`;
        const paired = await startPaired({
          turns: [
            call('read_file', { file_path: `/${WORKSPACE_FILE}` }),
            call('read_file', { file_path: `/shared/${WORKSPACE_FILE}` }),
            call(PRESENT_TOOL_NAME, { files: [{ path: `x/../shared/${WORKSPACE_FILE}` }] }),
            call('copy_file', {
              source_path: copySource,
              destination_path: `/${WORKSPACE_FILE}`,
            }),
            call(PRESENT_TOOL_NAME, { files: [{ path: WORKSPACE_FILE }] }),
            { content: '完成' },
          ],
          extraRows: disabledExcept('present'),
          serveArgs: ['--workspace', workspace],
        });
        opened.push(paired);
        const events = await paired.client.openEvents(paired.thread);
        await paired.client.runStart(paired.thread, '把工作區的報告交給我');
        const state = await foldTurn(events);
        await events.return?.(undefined);
        const [missing, shared, refused, copied, presented] = state.entries.filter(
          (entry): entry is ToolEntry => entry.kind === 'tool',
        );
        expect(missing?.text, '可寫根裡沒有這個檔').toContain('ENOENT');
        expect(shared?.text).toContain('部署方放的報告');
        expect(refused?.error).toContain(`Copy ${copySource} into your workspace with copy_file`);
        expect(copied?.status).toBe('done');
        expect(presented?.text).toBe(`Presented ${WORKSPACE_FILE}`);
        const delivered = (
          await settledSessionEvents(join(paired.home, 'sessions'), (events) =>
            events.some((event) => event.type === 'deliverables/presented'),
          )
        ).flatMap((event) => (event.type === 'deliverables/presented' ? [event.data.files] : []));
        expect(delivered).toEqual([[{ path: WORKSPACE_FILE }]]);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    });

    it('memory 來源讀不到部署方的檔：組合模式照樣在 serve 的日誌上警告', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'nkw-'));
      try {
        chmodSync(workspace, 0o700);
        const paired = await startPaired({
          turns: [{ content: '好。' }],
          extraRows: `${disabledExcept('memory')}- insert:\n    - id: memory\n      name: '@nexus/plugin-memory'\n      config: { sources: ['/MEMORY.md'] }\n`,
          serveArgs: ['--workspace', workspace],
        });
        opened.push(paired);
        const events = await paired.client.openEvents(paired.thread);
        await paired.client.runStart(paired.thread, '你好');
        await foldTurn(events);
        await events.return?.(undefined);
        await until(
          'memory 來源的警告',
          () => paired.leafLog().includes('來源 "/MEMORY.md" 不在 /shared/ 底下'),
          () => `${paired.compositionLog()}\n${paired.leafLog()}`,
        );
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    });

    it('ask-user 登記時帶的 rootOnly 在組合模式生效：子代理叫它被拒，沒有停下來問人', async () => {
      const paired = await startPaired({
        turns: [
          {
            content: '派出去',
            toolCalls: [
              {
                name: 'subagent',
                args: {
                  description: '問訪客姓名',
                  subagent_type: 'general-purpose',
                  run_in_background: false,
                },
              },
            ],
          },
          {
            content: '我問。',
            toolCalls: [{ name: ASK_USER_QUESTION_TOOL_NAME, args: { questions: QUESTIONS } }],
          },
          { content: '問不了。' },
          { content: '收工。' },
        ],
        extraRows: disabledExcept('ask-user'),
      });
      opened.push(paired);
      const events = await paired.client.openEvents(paired.thread);
      await paired.client.runStart(paired.thread, '叫子代理去問');
      const state = await foldTurn(events);
      await events.return?.(undefined);
      expect(state.pendings).toEqual([]);
      expect(await logTextOf(paired, DELEGATED_CALLER_MESSAGE)).toContain(DELEGATED_CALLER_MESSAGE);
    });
  },
);

interface Booted {
  readonly composition: Composition;
  readonly root: LeafRoot;
  readonly client: PairClient;
  readonly logs: string[];
  list(
    ids: readonly string[],
    configs?: Readonly<Record<string, unknown>>,
  ): ReturnType<typeof loadPluginConfig>;
}

const LISTED_MODULES: Readonly<Record<string, string>> = {
  [HOST_USES_ID]: import.meta.resolve('./kernel-host-uses.fixture.ts'),
  [OPTIONAL_DURABILITY_ID]: import.meta.resolve('./kernel-optional-durability.fixture.ts'),
  [SERVICE_PROVIDER_ID]: import.meta.resolve('./kernel-service-provider.fixture.ts'),
  [SERVICE_CONSUMER_ID]: import.meta.resolve('./kernel-service-consumer.fixture.ts'),
  [SERVICE_RIVAL_ID]: import.meta.resolve('./kernel-service-rival.fixture.ts'),
  [THREAD_SOURCE_ID]: import.meta.resolve('./kernel-thread-source.fixture.ts'),
  [TOOL_GATE_ID]: import.meta.resolve('./kernel-tool-gate.fixture.ts'),
  [EVENTS_ID]: import.meta.resolve('./kernel-events.fixture.ts'),
  'session-persistence': '@nexus/core/session-persistence',
  'skill-invocation': '@nexus/plugin-skills/invocation',
};

const dirs: string[] = [];
const booted: Booted[] = [];

afterEach(async () => {
  for (const one of booted.splice(0)) {
    one.client.close();
    await one.root.dispose().catch(() => undefined);
    await one.composition.stop();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot(options: LeafTreeOptions = {}): Promise<Booted> {
  const composition = await Composition.start(kernelTreeDocument());
  const root = createLeafRoot(options);
  const logs: string[] = [];
  const holder: { client?: PairClient } = {};
  const kernel = createKernelLeaf(
    root.tree,
    async (body) => {
      await holder.client?.call('report', { ...body });
    },
    async (rows, host) => {
      return holder.client?.call('tree', { rows: rows as never, host: host as never });
    },
    (line) => logs.push(line),
  );
  const client = await PairClient.connect({
    socketPath: composition.pairSocket,
    startupDeadlineMs: 20_000,
    register: { tools: [], hooks: [] },
    methods: kernel.methods(),
  });
  holder.client = client;
  await until(
    '葉子握手成功',
    () => composition.log().includes('葉子握手成功'),
    () => composition.log(),
  );
  const dir = mkdtempSync(join(tmpdir(), 'nexus-kernel-roster-'));
  dirs.push(dir);
  chmodSync(dir, 0o700);
  mkdirSync(dir, { recursive: true });
  const shipped = join(dir, 'cordis.yml');
  const one: Booted = {
    composition,
    root,
    client,
    logs,
    list: (ids, configs) => {
      const rows = ids
        .map((id) => {
          const config = configs?.[id] ?? ROSTER.find((entry) => entry.id === id)?.config;
          const configText = config === undefined ? '' : `  config: ${JSON.stringify(config)}\n`;
          return `- id: ${id}\n  name: '${LISTED_MODULES[id] ?? `@nexus/plugin-${id}`}'\n${configText}`;
        })
        .join('');
      writeFileSync(shipped, rows === '' ? '[]\n' : rows, { mode: 0o600 });
      chmodSync(shipped, 0o600);
      return loadPluginConfig(
        { shipped, overlays: [], warn: () => undefined },
        { tree: root.tree },
      );
    },
  };
  booted.push(one);
  return one;
}

describe.skipIf(BIN === undefined)(
  '各批共用：卸載（真的樹、真的葉子薄層、真的內核，#3459）',
  { timeout: 60_000 },
  () => {
    it.each(ROSTER.map((entry) => [entry.id, entry] as const))(
      '%s：從清單拿掉之後，signal 已 abort、它登記的東西收回、工具消失',
      async (_id, entry) => {
        const one = await boot();
        const mounted = await one.list([entry.id]);
        expect(mounted.dropped).toEqual([]);
        await until(
          `${entry.id} 在內核判 Active`,
          () => one.composition.log().includes(`內核：${entry.id} Loading → Active`),
          () => `${one.composition.log()}\n${one.logs.join('\n')}`,
        );
        if (entry.tool !== undefined) {
          expect(one.root.tree.kernelTools(entry.id)).toContain(entry.tool);
        }
        if (entry.preStep !== undefined) {
          expect(one.root.tree.kernelPreSteps(entry.id)).toEqual([entry.preStep]);
        }
        expect(one.root.tree.kernelResultListeners(entry.id)).toBe(entry.resultListeners ?? 0);
        expect(one.root.tree.kernelGates(entry.id)).toBe(entry.gates ?? 0);
        expect(one.root.tree.kernelMemorySources(entry.id)).toEqual(entry.memorySources ?? []);
        expect(one.root.tree.kernelRegistrations(entry.id)).toEqual({
          projections: entry.projections ?? [],
          skillSources: entry.skillSources ?? [],
          commands: [],
        });
        const removed = await one.list([]);
        expect(removed.dropped).toEqual([]);
        await until(
          `${entry.id} 收掉`,
          () => one.logs.some((line) => line.includes(`收掉 ${entry.id}`)),
          () => `${one.composition.log()}\n${one.logs.join('\n')}`,
        );
        const line = one.logs.find((candidate) => candidate.includes(`收掉 ${entry.id}`)) ?? '';
        expect(line).toContain('signal 已 abort');
        expect(line).toMatch(/收回 [1-9]\d* 筆登記/);
        expect(one.root.tree.kernelTools(entry.id)).toEqual([]);
        expect(one.root.tree.kernelPreSteps(entry.id)).toEqual([]);
        expect(one.root.tree.kernelResultListeners(entry.id)).toBe(0);
        expect(one.root.tree.kernelGates(entry.id)).toBe(0);
        expect(one.root.tree.kernelMemorySources(entry.id)).toEqual([]);
        expect(one.root.tree.kernelRegistrations(entry.id)).toEqual({
          projections: [],
          skillSources: [],
          commands: [],
        });
      },
    );
  },
);

describe.skipIf(BIN === undefined)(
  '宿主服務與選配依賴（真的樹、真的葉子薄層、真的內核，#3462）',
  { timeout: 60_000 },
  () => {
    const dump = (one: Booted) => () => `${one.composition.log()}\n${one.logs.join('\n')}`;
    const NOTHING = { projections: [], skillSources: [], commands: [] };

    it('四個服務各用一次；從清單拿掉之後三個登記處的登記都撤掉', async () => {
      const one = await boot();
      const mounted = await one.list(['session-persistence', HOST_USES_ID]);
      expect(mounted.dropped).toEqual([]);
      await until(
        '在內核判 Active',
        () => new RegExp(`${HOST_USES_ID} Loading → Active`).test(one.composition.log()),
        dump(one),
      );
      expect(one.root.tree.kernelRegistrations(HOST_USES_ID)).toEqual({
        projections: [HOST_USES_PROJECTION],
        skillSources: [HOST_USES_SKILL_SOURCE],
        commands: [HOST_USES_COMMAND],
      });
      expect(one.logs.join('\n')).toContain(
        `[${HOST_USES_ID}] checkpoint：會話 "host-uses-session" 不是這個行程裡一條活著的 thread 的 root`,
      );
      await one.list(['session-persistence']);
      await until(
        '收掉',
        () => one.logs.some((line) => line.includes(`收掉 ${HOST_USES_ID}`)),
        dump(one),
      );
      expect(one.logs.find((line) => line.includes(`收掉 ${HOST_USES_ID}`))).toContain(
        '收回 3 筆登記',
      );
      expect(one.root.tree.kernelRegistrations(HOST_USES_ID)).toEqual(NOTHING);
    });

    it('清單沒掛落盤：選配的列照常起來、拿不到；掛上就接上，拿掉又放開', async () => {
      const one = await boot();
      const got = () => one.logs.filter((line) => line.startsWith(`[${OPTIONAL_DURABILITY_ID}] `));
      const line = (what: string) => `[${OPTIONAL_DURABILITY_ID}] sessionDurability：${what}`;
      const mounted = await one.list([OPTIONAL_DURABILITY_ID]);
      expect(mounted.dropped).toEqual([]);
      await until('第一次掛上', () => got().length === 1, dump(one));
      await one.list(['session-persistence', OPTIONAL_DURABILITY_ID]);
      await until('接上', () => got().length === 2, dump(one));
      await one.list([OPTIONAL_DURABILITY_ID]);
      await until('放開', () => got().length === 3, dump(one));
      expect(got()).toEqual([line('沒有'), line('有'), line('沒有')]);
      expect(one.composition.log()).not.toMatch(
        new RegExp(`${OPTIONAL_DURABILITY_ID}.*(Failed|ApplyFailed)`),
      );
    });

    it('清單沒掛落盤：必填的列起不來，葉子收不到它，什麼都沒登記', async () => {
      const one = await boot();
      const mounted = await one.list([HOST_USES_ID]);
      expect(mounted.dropped.map((row) => [row.id, row.message])).toEqual([
        [HOST_USES_ID, expect.stringContaining(`沒有穩定成 ACTIVE：${HOST_USES_ID}`)],
      ]);
      expect(one.composition.log()).not.toMatch(new RegExp(`${HOST_USES_ID} Loading → Active`));
      expect(one.logs.filter((line) => line.startsWith(`[${HOST_USES_ID}]`))).toEqual([]);
      expect(one.root.tree.kernelRegistrations(HOST_USES_ID)).toEqual(NOTHING);
    });
  },
);

describe.skipIf(BIN === undefined)(
  '插件提供服務（真的樹、真的葉子薄層、真的內核，#3463）',
  { timeout: 60_000 },
  () => {
    const dump = (one: Booted) => () => `${one.composition.log()}\n${one.logs.join('\n')}`;
    const logged = (one: Booted, text: string) => () =>
      one.composition.log().includes(text) || one.logs.some((line) => line.includes(text));

    async function thread(mounted: Awaited<ReturnType<Booted['list']>>) {
      const { registry, dispose } = await loadPlugins([...mounted.plugins]);
      const read = {
        greeter: registry.services.get(GREETER_SERVICE) as Greeter | undefined,
        hostRead: registry.services.get(HOST_READ_SERVICE),
      };
      await dispose();
      return read;
    }

    it('提供、取用、卸載、重掛：卸載後消費者停在等待、舊 handle 回 Expired', async () => {
      greeterHandles.length = 0;
      const one = await boot();
      const both = [SERVICE_PROVIDER_ID, SERVICE_CONSUMER_ID];
      const mounted = await one.list(both);
      expect(mounted.dropped).toEqual([]);
      await until(
        '消費者叫到服務',
        logged(one, `[${SERVICE_CONSUMER_ID}] 你好，消費者（第 1 次）`),
        dump(one),
      );
      const first = greeterHandles[0];
      expect(first?.greet('測試')).toBe('你好，測試（第 2 次）');

      expect(one.root.tree.kernelServices(SERVICE_PROVIDER_ID)).toEqual([
        GREETER_SERVICE,
        HOST_READ_SERVICE,
      ]);
      const threads = [await thread(mounted), await thread(mounted)];
      for (const read of threads) {
        expect(read.greeter?.greet('宿主')).toMatch(/^你好，宿主（第 \d 次）$/);
        expect(read.hostRead).toEqual({ from: SERVICE_PROVIDER_ID });
      }

      const removed = await one.list([SERVICE_CONSUMER_ID]);
      await until('提供者收掉', logged(one, `收掉 ${SERVICE_PROVIDER_ID}`), dump(one));
      await until(
        '消費者停在等待',
        logged(one, `${SERVICE_CONSUMER_ID} Unloading → Pending`),
        dump(one),
      );
      expect(() => first?.greet('測試')).toThrow('Expired');
      expect(one.root.tree.kernelServices(SERVICE_PROVIDER_ID)).toEqual([]);
      expect(await thread(removed)).toEqual({ greeter: undefined, hostRead: undefined });
      expect(await thread(await one.list([SERVICE_CONSUMER_ID]))).toEqual({
        greeter: undefined,
        hostRead: undefined,
      });
      expect(greeterHandles).toHaveLength(1);

      const again = await one.list(both);
      expect(again.dropped).toEqual([]);
      await until('消費者重掛', () => greeterHandles.length === 2, dump(one));
      expect(greeterHandles[1]?.greet('重掛')).toMatch(/^你好，重掛（第 \d 次）$/);
      expect(() => first?.greet('測試')).toThrow('Expired');
      expect((await thread(again)).hostRead).toEqual({ from: SERVICE_PROVIDER_ID });
    });

    it('回傳少了宣告的服務：那一列起不來，什麼都沒交進樹', async () => {
      const one = await boot();
      const mounted = await one.list([SERVICE_PROVIDER_ID], {
        [SERVICE_PROVIDER_ID]: { omit: true },
      });
      expect(mounted.dropped.map((row) => [row.id, row.message])).toEqual([
        [SERVICE_PROVIDER_ID, expect.stringContaining(`宣告提供 ${GREETER_SERVICE}`)],
      ]);
      expect(one.composition.log()).not.toContain(`${SERVICE_PROVIDER_ID} Loading → Active`);
      expect(one.root.tree.kernelServices(SERVICE_PROVIDER_ID)).toEqual([]);
    });

    it('兩列提供同名服務：後來的那一列被內核拒（已經由前一列提供），前一列照舊', async () => {
      const one = await boot();
      expect((await one.list([SERVICE_PROVIDER_ID])).dropped).toEqual([]);
      const mounted = await one.list([SERVICE_PROVIDER_ID, SERVICE_RIVAL_ID]);
      const refused = `服務 ${GREETER_SERVICE} 已經由 ${SERVICE_PROVIDER_ID} 提供`;
      for (const id of [SERVICE_PROVIDER_ID, SERVICE_RIVAL_ID]) {
        expect(mounted.dropped.find((row) => row.id === id)?.message).toContain(refused);
      }
      await until('後來的收掉', logged(one, `收掉 ${SERVICE_RIVAL_ID}`), dump(one));
      expect(one.composition.log()).not.toContain(`收掉 ${SERVICE_PROVIDER_ID}`);
      expect(one.logs.filter((line) => line.includes(`收掉 ${SERVICE_PROVIDER_ID}`))).toEqual([]);
      expect(one.root.tree.kernelServices(SERVICE_RIVAL_ID)).toEqual([]);
      const kept = await one.list([SERVICE_PROVIDER_ID]);
      expect(kept.dropped).toEqual([]);
      expect((await thread(kept)).greeter?.greet('宿主')).toBe('你好，宿主（第 1 次）');
    });
  },
);

describe.skipIf(BIN === undefined)(
  '逐條 thread 的工具來源（真的樹、真的葉子薄層、真的內核、真的組裝，#3466）',
  { timeout: 120_000 },
  () => {
    const dump = (one: Booted) => () => `${one.composition.log()}\n${one.logs.join('\n')}`;
    const grants = new Map([[LISTED_MODULES[THREAD_SOURCE_ID]!, THREAD_PROBE_SERVICES]]);

    async function mounted(one: Booted, config?: Readonly<Record<string, unknown>>) {
      return one.list(
        [THREAD_SOURCE_ID],
        config === undefined ? {} : { [THREAD_SOURCE_ID]: config },
      );
    }

    async function assembled(
      one: Booted,
      assembly: NexusAssembly,
      list: Awaited<ReturnType<Booted['list']>>,
      threadId: string,
      workspace?: string,
    ) {
      const before = records.length;
      const plugins = withScriptedModel(
        [...(await shippedPlugins()), ...list.plugins],
        [
          { content: '叫探針', toolCalls: [{ name: THREAD_PROBE_TOOL, args: {} }] },
          { content: '完成' },
        ],
      );
      const built = await assembly.create(
        {
          live: false,
          ...(workspace === undefined ? {} : { workspace, sandbox: 'workspace-write' as const }),
        },
        { plugins },
      );
      const sessions = new SessionRegistry(threadId);
      const attachment = built.attachSessions(sessions);
      const looked = (one.root.tree.hostService('fs') as FsLookupService).forCall({
        configurable: { thread_id: threadId, checkpoint_ns: 'tools:a' },
      });
      return {
        built,
        sessions,
        calls: records.length - before,
        record: records[before],
        hasWorkspace: looked.kind === 'ok' ? looked.fs.hasWorkspace() : looked.kind,
        async close() {
          await attachment.detach();
          await built.dispose();
        },
      };
    }

    function workspaceDir(): string {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nexus-kernel-thread-')));
      dirs.push(dir);
      chmodSync(dir, 0o700);
      return dir;
    }

    it('每條 thread 叫一次，沒授權的 gate 回 Denied、其他每一項都通；卸載後不再叫', async () => {
      records.length = 0;
      const one = await boot({ contained: true, threadServiceGrants: grants });
      const list = await mounted(one);
      expect(list.dropped).toEqual([]);
      await until(
        '在內核判 Active',
        () => one.composition.log().includes(`${THREAD_SOURCE_ID} Loading → Active`),
        dump(one),
      );
      expect(one.root.tree.kernelThreadSources(THREAD_SOURCE_ID)).toBe(2);
      expect(one.root.tree.kernelThreadSources('echo')).toBe(0);
      const assembly = await one.root.boot('serve', { plugins: list.plugins });

      const workspace = workspaceDir();
      const first = await assembled(one, assembly, list, 'thread-a', workspace);
      expect(first.calls).toBe(1);
      const record = first.record!;
      expect(record.sandboxRoot).toBe(workspace);
      expect(record.hasContainment).toBe(true);
      expect(record.undeclared).toContain('沒有在 tools.threadSource() 宣告');
      expect(record.gate).toContain('gate 回 Denied');
      expect(record.secondSharesObject).toBe(true);
      expect(first.built.warnings.map((warning) => warning.message)).toContain(
        THREAD_PROBE_WARNING,
      );

      const state = await first.built.agent.invoke(toAgentInvocation('跑一次'), {
        configurable: { thread_id: 'thread-a' },
      });
      expect(JSON.stringify(state)).toContain(`${THREAD_PROBE_TOOL} 跑過了`);
      const model = first.built.model as ScriptedChatModel;
      expect(model.boundToolNames).toContain(THREAD_PROBE_TOOL);
      expect(model.boundToolNames).not.toContain(THREAD_PROBE_HIDDEN);
      expect(JSON.stringify(model.prompts[0])).toContain(THREAD_PROBE_SECTION);
      expect(record.executed).toContain(THREAD_PROBE_TOOL);
      expect(record.preSteps).toBeGreaterThan(0);
      expect(record.joined[0]).toBeDefined();
      expect(record.disposed).toBe(false);
      await first.close();
      expect(record.disposed).toBe(true);

      const second = await assembled(one, assembly, list, 'thread-b');
      expect(second.calls).toBe(1);
      expect(second.hasWorkspace).toBe(true);
      expect(second.record!.sandboxRoot).toBeUndefined();
      expect(second.record!.shared).not.toBe(record.shared);
      await second.close();

      const removed = await one.list([]);
      await until(
        '收掉',
        () => one.logs.some((line) => line.includes(`收掉 ${THREAD_SOURCE_ID}`)),
        dump(one),
      );
      expect(one.root.tree.kernelThreadSources(THREAD_SOURCE_ID)).toBe(0);
      const third = await assembled(one, assembly, removed, 'thread-c');
      expect(third.calls).toBe(0);
      expect(third.hasWorkspace).toBe(false);
      await third.close();

      const again = await mounted(one);
      await until('重掛', () => one.root.tree.kernelThreadSources(THREAD_SOURCE_ID) > 0, dump(one));
      const fourth = await assembled(one, assembly, again, 'thread-d');
      expect(fourth.calls).toBe(1);
      await fourth.close();
    });

    it('宣告了沒授權的服務：那一列起不來，什麼都沒登記', async () => {
      records.length = 0;
      const one = await boot({ contained: true, threadServiceGrants: grants });
      const list = await mounted(one, { ungrantedServices: ['channel'] });
      expect(list.dropped.map((row) => [row.id, row.message])).toEqual([
        [THREAD_SOURCE_ID, expect.stringContaining('channel 沒有授權給這顆插件')],
      ]);
      expect(one.root.tree.kernelThreadSources(THREAD_SOURCE_ID)).toBe(0);
    });
  },
);

describe.skipIf(BIN === undefined)(
  '葉子的事件訂閱（真的樹、真的葉子薄層、真的內核、真的組裝，#3467）',
  { timeout: 120_000 },
  () => {
    const grants = new Set([LISTED_MODULES[EVENTS_ID]!]);
    const dump = (one: Booted) => () => `${one.composition.log()}\n${one.logs.join('\n')}`;

    const call = (veto: boolean): ScriptedTurn => ({
      content: '叫探針',
      toolCalls: [{ name: EVENTS_TOOL, args: { veto } }],
    });

    async function assembled(
      assembly: NexusAssembly,
      list: Awaited<ReturnType<Booted['list']>>,
      threadId: string,
      turns: readonly ScriptedTurn[],
    ) {
      const plugins = withScriptedModel([...(await shippedPlugins()), ...list.plugins], turns);
      const built = await assembly.create({ live: false }, { plugins });
      const attachment = built.attachSessions(new SessionRegistry(threadId));
      return {
        async say(text: string): Promise<string> {
          const state = await built.agent.invoke(toAgentInvocation(text), {
            configurable: { thread_id: threadId },
          });
          return JSON.stringify(state);
        },
        async close() {
          await attachment.detach();
          await built.dispose();
        },
      };
    }

    async function mounted(one: Booted, config?: Readonly<Record<string, unknown>>) {
      const list = await one.list([EVENTS_ID], config === undefined ? {} : { [EVENTS_ID]: config });
      expect(list.dropped).toEqual([]);
      await until(
        '在內核判 Active',
        () => one.composition.log().includes(`${EVENTS_ID} Loading → Active`),
        dump(one),
      );
      return list;
    }

    it('三種派發照各事件的宣告收到，不呼叫 next() 就否決；卸載後開著與新開的 thread 都收不到', async () => {
      trail.length = 0;
      const one = await boot({ eventInterceptGrants: grants });
      const list = await mounted(one);
      const declared = [
        'tools/pre-execute',
        'tools/execute',
        'agent/turn-stopping',
        'tools/result',
      ];
      expect(one.root.tree.kernelSubscriptions(EVENTS_ID)).toEqual(declared);
      const assembly = await one.root.boot('serve', { plugins: list.plugins });
      const open = await assembled(assembly, list, 'thread-a', [
        call(false),
        { content: '完成' },
        call(true),
        { content: '完成' },
        call(true),
        { content: '完成' },
      ]);

      expect(await open.say('放行')).toContain('本體跑過了');
      expect(trail).toEqual([
        `pre:${EVENTS_TOOL}`,
        'pre-next:allow',
        `execute:${EVENTS_TOOL}`,
        'body:false',
        `result:${EVENTS_TOOL}`,
        'stopping',
      ]);

      trail.length = 0;
      expect(await open.say('否決')).toContain(EVENTS_VETO);
      expect(trail).toContain('veto');
      expect(trail.filter((line) => line.startsWith('body:'))).toEqual([]);

      await one.list([]);
      await until(
        '收掉',
        () => one.logs.some((line) => line.includes(`收掉 ${EVENTS_ID}`)),
        dump(one),
      );
      expect(one.root.tree.kernelSubscriptions(EVENTS_ID)).toEqual([]);

      trail.length = 0;
      expect(await open.say('卸載後，開著的 thread')).toContain('本體跑過了');
      expect(trail).toEqual(['body:true']);
      await open.close();

      trail.length = 0;
      const fresh = await assembled(assembly, await one.list([]), 'thread-b', [
        call(true),
        { content: '完成' },
      ]);
      await fresh.say('卸載後，新的 thread');
      expect(trail).toEqual([]);
      await fresh.close();
    });

    listenerReconfigureScenarios(async (options) => (await boot(options)).root);
    listenerExpiryScenarios(boot);

    it('不在攔截授權名單上的列訂 waterfall 事件 → 那一列掛不起來', async () => {
      const one = await boot({ eventInterceptGrants: new Set<string>() });
      const list = await one.list([EVENTS_ID]);
      await until(
        '內核判失敗',
        () => one.composition.log().includes('沒有授權訂攔截事件 tools/pre-execute'),
        dump(one),
      );
      expect(one.root.tree.kernelSubscriptions(EVENTS_ID)).toEqual([]);
      expect(list.dropped).toEqual([expect.objectContaining({ id: EVENTS_ID })]);
    });

    it('沒宣告的事件訂不到', async () => {
      denials.length = 0;
      const one = await boot({ eventInterceptGrants: grants });
      await mounted(one, { undeclared: true });
      expect(denials).toEqual([expect.stringContaining('tools/post-execute，events.on 回 Denied')]);
      expect(one.root.tree.kernelSubscriptions(EVENTS_ID)).not.toContain('tools/post-execute');
    });
  },
);

describe.skipIf(BIN === undefined)(
  '葉子的工具閘門只能更嚴（真的樹、真的葉子薄層、真的內核、真的核准鏈，#3465）',
  { timeout: 60_000 },
  () => {
    const grants = new Set([LISTED_MODULES[TOOL_GATE_ID]!]);
    const dump = (one: Booted) => () => `${one.composition.log()}\n${one.logs.join('\n')}`;

    async function mounted(one: Booted, config: Readonly<Record<string, unknown>>) {
      const list = await one.list([TOOL_GATE_ID], { [TOOL_GATE_ID]: config });
      expect(list.dropped).toEqual([]);
      await until(
        '在內核判 Active',
        () => one.composition.log().includes(`${TOOL_GATE_ID} Loading → Active`),
        dump(one),
      );
      return list;
    }

    async function decide(
      list: Awaited<ReturnType<Booted['list']>>,
      later: PreToolDecision,
    ): Promise<{ decision: PreToolDecision; laterRuns: number }> {
      let laterRuns = 0;
      const behind: NexusPlugin = {
        name: 'later-gate',
        apply(registry) {
          registry.approvals.gate(() => {
            laterRuns += 1;
            return later;
          });
        },
      };
      const { registry, dispose } = await loadPlugins([...list.plugins, { plugin: behind }]);
      try {
        const decision = await runApprovalGate(registry.approvals.listeners(), {
          name: 'any_tool',
          args: {},
          callId: 'c1',
        });
        return { decision, laterRuns };
      } finally {
        await dispose();
      }
    }

    const DENY: PreToolDecision = { kind: 'deny', reason: '後面的閘門不給' };
    const ALLOW: PreToolDecision = { kind: 'allow' };

    describe.each(['tools', 'thread'] as const)('掛在 %s.gate', (via) => {
      it('葉子回 allow、後面的閘門回 deny：deny', async () => {
        const one = await boot({ toolGateGrants: grants });
        const list = await mounted(one, { via, answer: 'allow' });
        gateCalls.length = 0;
        expect((await decide(list, DENY)).decision).toEqual(DENY);
        expect(gateCalls).toEqual(['any_tool']);
      });

      it('葉子回 ask、後面的閘門回 allow：ask', async () => {
        const one = await boot({ toolGateGrants: grants });
        const list = await mounted(one, { via, answer: 'ask' });
        expect((await decide(list, ALLOW)).decision).toEqual({
          kind: 'ask',
          reason: TOOL_GATE_REASON,
        });
      });

      it('葉子自己叫兩次 next：後面的閘門只跑一次', async () => {
        const one = await boot({ toolGateGrants: grants });
        const list = await mounted(one, { via, answer: 'allow', nextCalls: 2 });
        gateNexts.length = 0;
        const { decision, laterRuns } = await decide(list, DENY);
        expect(gateNexts).toEqual(['deny', 'deny']);
        expect(laterRuns).toBe(1);
        expect(decision).toEqual(DENY);
      });
    });

    describe.each(['tools', 'thread'] as const)('掛在 %s.gateRules', (via) => {
      it('葉子的規則回 ask、後面的閘門回 deny：deny', async () => {
        const one = await boot({ toolGateGrants: grants });
        const list = await mounted(one, { via, form: 'rules', answer: 'ask' });
        expect((await decide(list, DENY)).decision).toEqual(DENY);
      });

      it('葉子的規則回 ask、後面的閘門回 allow：ask', async () => {
        const one = await boot({ toolGateGrants: grants });
        const list = await mounted(one, { via, form: 'rules', answer: 'ask' });
        expect((await decide(list, ALLOW)).decision).toEqual({
          kind: 'ask',
          reason: TOOL_GATE_REASON,
        });
      });
    });

    it('沒授權的列叫 tools.gateRules：Denied，那一列起不來、什麼都沒登記', async () => {
      const one = await boot();
      const list = await one.list([TOOL_GATE_ID], { [TOOL_GATE_ID]: { form: 'rules' } });
      expect(list.dropped.map((row) => [row.id, row.message])).toEqual([
        [TOOL_GATE_ID, expect.stringContaining('gate 回 Denied')],
      ]);
      expect(one.root.tree.kernelGates(TOOL_GATE_ID)).toBe(0);
    });

    it('沒授權的列叫 thread.gateRules：Denied，那條 thread 組不起來', async () => {
      const one = await boot();
      const list = await mounted(one, { via: 'thread', form: 'rules', answer: 'ask' });
      await expect(decide(list, ALLOW)).rejects.toThrow('gate 回 Denied');
    });

    it('列卸載後閘門撤掉，重掛又接上', async () => {
      const one = await boot({ toolGateGrants: grants });
      await mounted(one, { answer: 'ask' });
      expect(one.root.tree.kernelGates(TOOL_GATE_ID)).toBe(1);
      const removed = await one.list([]);
      await until(
        '收掉',
        () => one.logs.some((line) => line.includes(`收掉 ${TOOL_GATE_ID}`)),
        dump(one),
      );
      expect(one.root.tree.kernelGates(TOOL_GATE_ID)).toBe(0);
      gateCalls.length = 0;
      expect((await decide(removed, ALLOW)).decision).toEqual(ALLOW);
      expect(gateCalls).toEqual([]);
      await mounted(one, { answer: 'ask' });
      await until('重掛', () => one.root.tree.kernelGates(TOOL_GATE_ID) === 1, dump(one));
    });

    it('沒授權的列叫 tools.gate：Denied，那一列起不來、什麼都沒登記', async () => {
      const one = await boot();
      const list = await one.list([TOOL_GATE_ID]);
      expect(list.dropped.map((row) => [row.id, row.message])).toEqual([
        [TOOL_GATE_ID, expect.stringContaining('gate 回 Denied')],
      ]);
      expect(one.root.tree.kernelGates(TOOL_GATE_ID)).toBe(0);
    });

    it('沒授權的列叫 thread.gate：Denied，那條 thread 組不起來', async () => {
      const one = await boot();
      const list = await mounted(one, { via: 'thread', answer: 'ask' });
      await expect(decide(list, ALLOW)).rejects.toThrow('gate 回 Denied');
    });
  },
);
