import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PairClient } from '@nexus/host-bridge';
import { AGENT_INSTRUCTIONS_MIDDLEWARE_NAME } from '@nexus/plugin-agent-instructions';
import { ASK_USER_QUESTION_TOOL_NAME, DELEGATED_CALLER_MESSAGE } from '@nexus/plugin-ask-user';
import { PRESENT_TOOL_NAME } from '@nexus/plugin-present';
import { RUN_JAVASCRIPT_TOOL_NAME } from '@nexus/plugin-quickjs';
import { TIME_CONTEXT_MARKER, TIME_CONTEXT_MIDDLEWARE_NAME } from '@nexus/plugin-time-context';
import { TODO_TOOL_NAME } from '@nexus/plugin-todo';
import {
  answerResponse,
  emptyConversation,
  isQuestionPending,
  reduceConversation,
} from '@nexus/wire';
import type { ConversationState, Event, ToolEntry } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { foldTurn } from './fixtures.js';
import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { loadPluginConfig } from './plugin-config.js';
import type { ScriptedTurn } from './scripted-model.js';
import { closedSessionEvents, sessionsUnder } from './session-files.fixture.js';

const QUESTIONS = [
  { id: 'name', question: '訪客姓名？', header: '姓名' },
  { id: 'day', question: '哪一天？', options: [{ label: '週一' }, { label: '週二' }] },
];
const WORKSPACE_FILE = 'report.md';
const AGENTS_TEXT = '內核整合測試的工作區規矩。';

interface Turn {
  readonly state: ConversationState;
}

interface CallContext {
  readonly paired: Paired;
  say(text: string): Promise<Turn>;
  logText(): Promise<string>;
}

interface RosterEntry {
  readonly id: string;
  readonly listRow?: string;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly tool?: string;
  readonly resultListeners?: number;
  readonly preStep?: string;
  readonly turns: readonly ScriptedTurn[];
  readonly workspace?: Readonly<Record<string, string>>;
  call(context: CallContext): Promise<void>;
}

const ROSTER: readonly RosterEntry[] = [
  {
    id: 'echo',
    tool: 'echo',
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
      expect(await logText()).toContain(AGENTS_TEXT);
    },
  },
  {
    id: 'time-context',
    preStep: TIME_CONTEXT_MIDDLEWARE_NAME,
    turns: [{ content: '好。' }],
    async call({ say, logText }) {
      await say('現在幾點');
      expect(await logText()).toContain(TIME_CONTEXT_MARKER);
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
      expect(await logText()).toContain('寫報告');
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
      expect(await logText()).toContain(`"files":[{"path":"${WORKSPACE_FILE}"}]`);
    },
  },
  {
    id: 'quickjs',
    tool: RUN_JAVASCRIPT_TOOL_NAME,
    listRow: "- insert:\n    - id: quickjs\n      name: '@nexus/plugin-quickjs'\n",
    turns: [
      {
        content: '算一下',
        toolCalls: [{ name: RUN_JAVASCRIPT_TOOL_NAME, args: { code: '6 * 7' } }],
      },
      { content: '完成' },
    ],
    async call({ say }) {
      const { state } = await say('六乘七');
      const card = state.entries.find(
        (entry): entry is ToolEntry =>
          entry.kind === 'tool' && entry.name === RUN_JAVASCRIPT_TOOL_NAME,
      );
      expect(card?.status).toBe('done');
      expect(card?.text).toContain('42');
    },
  },
];

async function logTextOf(paired: Paired): Promise<string> {
  const sessions = join(paired.home, 'sessions');
  if (!existsSync(sessions)) return '';
  const parts: string[] = [];
  for (const session of await sessionsUnder(sessions)) {
    for (const event of await closedSessionEvents(session)) {
      parts.push(JSON.stringify(event.data));
    }
  }
  return parts.join('\n');
}

const opened: Paired[] = [];
afterEach(async () => {
  for (const one of opened.splice(0)) await one.close();
});

const shippedRows = ROSTER.filter((entry) => entry.listRow === undefined);

const disabledExcept = (id: string): string =>
  shippedRows
    .filter((entry) => entry.id !== id)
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
            logText: () => logTextOf(paired),
          };
          await entry.call(context);
          await until(
            `${entry.id} 在內核判 Active`,
            () => new RegExp(`${entry.id} Loading → Active`).test(paired.compositionLog()),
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
      expect(await logTextOf(paired)).toContain(DELEGATED_CALLER_MESSAGE);
    });

    it('memory 在組合模式下停在等待：不拋、對話照常，也沒有判 Active（交 #3415）', async () => {
      const paired = await startPaired({
        turns: [{ content: '好。' }],
        extraRows: `${shippedRows.map((entry) => `- id: ${entry.id}\n  disabled: true\n`).join('')}- insert:\n    - id: memory\n      name: '@nexus/plugin-memory'\n`,
      });
      opened.push(paired);
      const events = await paired.client.openEvents(paired.thread);
      await paired.client.runStart(paired.thread, '你好');
      const state = await foldTurn(events);
      await events.return?.(undefined);
      expect(state.entries.some((entry) => entry.kind === 'ai')).toBe(true);
      expect(paired.compositionLog()).not.toMatch(/memory.*(Active|Failed|ApplyFailed)/);
      expect(paired.leafLog()).not.toContain('這個葉子沒有 memory');
    });
  },
);

interface Booted {
  readonly composition: Composition;
  readonly root: CordisRoot;
  readonly client: PairClient;
  readonly logs: string[];
  list(ids: readonly string[]): ReturnType<typeof loadPluginConfig>;
}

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

describe.skipIf(BIN === undefined)(
  '各批共用：卸載（真的樹、真的葉子薄層、真的內核，#3459）',
  { timeout: 60_000 },
  () => {
    async function boot(): Promise<Booted> {
      const composition = await Composition.start(kernelTreeDocument());
      const root = createCordisRoot();
      root.tree.hostKernel();
      const logs: string[] = [];
      const holder: { client?: PairClient } = {};
      const kernel = createKernelLeaf(
        root.tree,
        async (body) => {
          await holder.client?.call('report', { ...body });
        },
        async (rows) => {
          await holder.client?.call('tree', { rows: rows as never });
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
        list: (ids) => {
          const rows = ids
            .map((id) => {
              const config = ROSTER.find((entry) => entry.id === id)?.config;
              const configText =
                config === undefined ? '' : `  config: ${JSON.stringify(config)}\n`;
              return `- id: ${id}\n  name: '@nexus/plugin-${id}'\n${configText}`;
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

    it.each(ROSTER.map((entry) => [entry.id, entry] as const))(
      '%s：從清單拿掉之後，signal 已 abort、它登記的東西收回、工具消失',
      async (_id, entry) => {
        const one = await boot();
        const mounted = await one.list([entry.id]);
        expect(mounted.dropped).toEqual([]);
        await until(
          `${entry.id} 在內核判 Active`,
          () => new RegExp(`${entry.id} Loading → Active`).test(one.composition.log()),
          () => `${one.composition.log()}\n${one.logs.join('\n')}`,
        );
        if (entry.tool !== undefined) {
          expect(one.root.tree.kernelTools(entry.id)).toContain(entry.tool);
        }
        if (entry.preStep !== undefined) {
          expect(one.root.tree.kernelPreSteps(entry.id)).toEqual([entry.preStep]);
        }
        expect(one.root.tree.kernelResultListeners(entry.id)).toBe(entry.resultListeners ?? 0);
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
      },
    );
  },
);
