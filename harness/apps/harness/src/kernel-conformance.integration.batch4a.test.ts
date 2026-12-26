import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SessionRegistry } from '@nexus/core';
import { PairClient } from '@nexus/host-bridge';
import {
  EXIT_PLAN_MODE_TOOL_NAME,
  PLAN_APPROVE_LABEL,
  PLAN_APPROVED_MESSAGE,
  PLAN_ENTERED_MESSAGE,
  PLAN_LEFT_MESSAGE,
  PLAN_REVIEW_DISMISSED_MESSAGE,
  PLAN_REVIEW_QUESTION_ID,
  manifest as planModeManifest,
  plugin as planMode,
} from '@nexus/plugin-plan-mode';
import { leafShapeOf } from '@nexus/sdk/v2';
import {
  answerResponse,
  cancelResponse,
  emptyConversation,
  isQuestionPending,
  reduceConversation,
} from '@nexus/wire';
import type { ConversationState, ToolEntry } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { createLeafRoot } from './leaf-root.js';
import type { NexusAssembly } from './cordis-root.js';
import type { LeafRoot } from './leaf-root.js';
import { foldTurn, shippedPlugins, withScriptedModel } from './fixtures.js';
import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import { stepPayload } from './kernel-conformance-hooks.testkit.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { toAgentInvocation } from './messages.js';
import { loadPluginConfig } from './plugin-config.js';
import type { ScriptedChatModel, ScriptedTurn } from './scripted-model.js';
import {
  closedSessionEvents,
  sessionsUnder,
  settledSessionEvents,
} from './session-files.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const GUARD = { timeout: 120_000 };
const GUIDANCE = '【批 4a 計劃指引】先探索與設計，不要動手改東西。';
const PLAN = '# 批 4a 的計劃\n\n先讀，再寫。';

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;

function bindings(): Bindings {
  const live = new Set<object>();
  const take = (scope: RowScope): object => {
    const token = {};
    live.add(token);
    scope.defer(() => {
      live.delete(token);
    });
    return token;
  };
  return {
    handles: {
      tools: (scope) => ({ register: () => take(scope), threadSource: () => take(scope) }),
      commands: (scope) => ({ register: () => take(scope) }),
      sessionLookup: () => ({ forCall: () => ({ kind: 'not-attached' }) }),
      approvalChannel: () => ({ current: () => ({ kind: 'human' }) }),
    },
    residue: () => live.size,
    samples: {
      'thread:agent/pre-step': [[stepPayload()]],
      'thread:section': [[{ call: undefined }]],
    },
  };
}

describe.skipIf(BIN === undefined)(
  '批 4a 的新一致性套件：真的內核加真的葉子（#3412）',
  GUARD,
  () => {
    it('plan-mode（contract: v2）十格全綠，而且真的跑了', async () => {
      const result = await checkKernelConformance({
        row: 'plan-mode',
        manifest: planModeManifest,
        plugin: leafShapeOf(planMode),
        config: { guidance: GUIDANCE, startActive: true },
        bindings,
      });
      expect(result.failures).toEqual([]);
      expect(result.ran).toBe(true);
    });

    it('突變：把 commands 從 manifest 拿掉、apply 仍用 → 掛不上來，unload 紅', async () => {
      const result = await checkKernelConformance({
        row: 'plan-mode',
        manifest: {
          ...planModeManifest,
          consumes: planModeManifest.consumes.filter((item) => item.token !== 'commands'),
        },
        plugin: leafShapeOf(planMode),
        config: { guidance: GUIDANCE },
        bindings,
      });
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toContain('unload');
      expect(result.failures.map((failure) => failure.message).join('\n')).toContain('掛不上來');
    });
  },
);

const opened: Paired[] = [];
interface Booted {
  readonly composition: Composition;
  readonly root: LeafRoot;
  readonly client: PairClient;
  readonly logs: string[];
  list(rows: string): ReturnType<typeof loadPluginConfig>;
}
const booted: Booted[] = [];

afterEach(async () => {
  for (const paired of opened.splice(0)) await paired.close();
  for (const one of booted.splice(0)) {
    one.client.close();
    await one.root.dispose().catch(() => undefined);
    await one.composition.stop();
  }
});

const PLAN_ROW = (config: Record<string, unknown>): string =>
  `- id: plan-mode\n  name: '@nexus/plugin-plan-mode'\n  config: ${JSON.stringify(config)}\n`;

async function paired(turns: readonly ScriptedTurn[]): Promise<Paired> {
  const one = await startPaired({
    turns,
    extraRows: `- id: plan-mode\n  config: ${JSON.stringify({ guidance: GUIDANCE })}\n`,
  });
  opened.push(one);
  return one;
}

interface LogEvent {
  readonly type: string;
  readonly data: unknown;
}

async function rootLog(one: Paired): Promise<LogEvent[]> {
  const sessions = join(one.home, 'sessions');
  if (!existsSync(sessions)) return [];
  const events: LogEvent[] = [];
  for (const session of await sessionsUnder(sessions)) {
    for (const event of await closedSessionEvents(session)) events.push(event);
  }
  return events;
}

async function say(one: Paired, text: string): Promise<void> {
  const events = await one.client.openEvents(one.thread);
  await one.client.runStart(one.thread, text);
  await foldTurn(events);
  await events.return?.(undefined);
}

async function review(
  one: Paired,
  respond: (questionId: string) => ReturnType<typeof answerResponse>,
): Promise<ConversationState> {
  const events = await one.client.openEvents(one.thread);
  await one.client.runStart(one.thread, '幫我改一下');
  let state: ConversationState = emptyConversation();
  const pull = async (): Promise<void> => {
    const step = await events.next();
    if (step.done === true) throw new Error(`下行在審核收完之前就斷了\n${one.leafLog()}`);
    state = reduceConversation(state, step.value);
  };
  const status = (): ConversationState['status'] => state.status;
  while (status() !== 'awaiting-input') await pull();
  const pending = state.pendings[0];
  if (pending === undefined || !isQuestionPending(pending)) {
    throw new Error(`掛著的不是提問：${JSON.stringify(pending)}`);
  }
  expect(pending.questions[0]).toMatchObject({ id: PLAN_REVIEW_QUESTION_ID, detail: PLAN });
  await one.client.inputRespond(one.thread, {
    namespace: [...pending.namespace],
    interrupt_id: pending.interruptId,
    response: respond(PLAN_REVIEW_QUESTION_ID),
  });
  while (status() !== 'idle') await pull();
  await events.return?.(undefined);
  return state;
}

const exitCard = (state: ConversationState): ToolEntry | undefined =>
  state.entries.find(
    (entry): entry is ToolEntry => entry.kind === 'tool' && entry.name === EXIT_PLAN_MODE_TOOL_NAME,
  );

const exitCall: ScriptedTurn = {
  content: '交計劃。',
  toolCalls: [{ name: EXIT_PLAN_MODE_TOOL_NAME, args: { plan: PLAN } }],
};

describe.skipIf(BIN === undefined)(
  '批 4a 在組合模式的 serve：/plan 與 exit_plan_mode（真的組合行程加真的對話行程）',
  GUARD,
  () => {
    const diagnose = (one: Paired) => (): string => `${one.compositionLog()}\n${one.leafLog()}`;

    it('清單列掛上、/plan 進出、同意後下一步之前寫下離開模式', async () => {
      const one = await paired([{ content: '好。' }, exitCall, { content: '照計劃做完。' }]);
      await say(one, '你好');
      await until(
        'plan-mode 在內核判 Active',
        () => one.compositionLog().includes('plan-mode Loading → Active'),
        diagnose(one),
      );

      const entered = await one.client.slashRun(one.thread, '/plan');
      expect(JSON.stringify(entered)).toContain(PLAN_ENTERED_MESSAGE);
      const left = await one.client.slashRun(one.thread, '/plan off');
      expect(JSON.stringify(left)).toContain(PLAN_LEFT_MESSAGE);
      await one.client.slashRun(one.thread, '/plan');

      const state = await review(one, (id) =>
        answerResponse([{ id, selected: [PLAN_APPROVE_LABEL] }]),
      );
      expect(exitCard(state)?.status).toBe('done');
      expect(exitCard(state)?.text).toBe(PLAN_APPROVED_MESSAGE);
      expect(JSON.stringify(state.entries)).toContain('照計劃做完。');

      await expect
        .poll(
          async () =>
            (await rootLog(one))
              .filter((event) => event.type === 'plan/mode')
              .map((event) => event.data),
          { timeout: 20_000, interval: 200 },
        )
        .toEqual([{ active: true }, { active: false }, { active: true }, { active: false }]);
      const endedTurns = (soFar: readonly LogEvent[]): number =>
        soFar.filter((event) => event.type === 'turn/end').length;
      const log = await settledSessionEvents(
        join(one.home, 'sessions'),
        (soFar) => endedTurns(soFar) >= 3,
      );
      expect(endedTurns(log)).toBe(3);
      const types = log.map((event) => event.type);
      const lastTurn = types.slice(types.lastIndexOf('turn/start'));
      const result = lastTurn.lastIndexOf('tool/result');
      expect(lastTurn.slice(result, result + 3)).toEqual([
        'tool/result',
        'plan/mode',
        'request/system',
      ]);
    });

    it('關掉審核那一題：這一輪在工具之後收掉，不再叫模型', async () => {
      const one = await paired([{ content: '好。' }, exitCall, { content: '不該被叫到' }]);
      await say(one, '你好');
      await one.client.slashRun(one.thread, '/plan');
      const state = await review(one, () => cancelResponse());
      expect(exitCard(state)?.status).toBe('done');
      expect(exitCard(state)?.text).toBe(PLAN_REVIEW_DISMISSED_MESSAGE);
      expect(JSON.stringify(state.entries)).not.toContain('不該被叫到');
    });
  },
);

async function boot(): Promise<Booted> {
  const composition = await Composition.start(kernelTreeDocument());
  const root = createLeafRoot();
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
  const dir = temps.tempDir('nexus-kernel-batch4a-', { mode: 0o700 });
  const shipped = join(dir, 'cordis.yml');
  const one: Booted = {
    composition,
    root,
    client,
    logs,
    list: (rows) => {
      writeFileSync(shipped, rows, { mode: 0o600 });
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
  '批 4a 在組合模式的樹：指引段與卸載（真的樹、真的葉子薄層、真的內核、真的組裝）',
  GUARD,
  () => {
    async function oneStep(
      assembly: NexusAssembly,
      list: Awaited<ReturnType<Booted['list']>>,
      threadId: string,
    ): Promise<ScriptedChatModel> {
      const base = (await shippedPlugins()).filter((entry) => entry.id !== 'plan-mode');
      const plugins = withScriptedModel([...base, ...list.plugins], [{ content: '好。' }]);
      const built = await assembly.create({ live: false }, { plugins });
      const attachment = built.attachSessions(new SessionRegistry(threadId));
      try {
        await built.agent.invoke(toAgentInvocation('跑一次'), {
          configurable: { thread_id: threadId },
        });
        return built.model as ScriptedChatModel;
      } finally {
        await attachment.detach();
        await built.dispose();
      }
    }

    it('新 thread 拿到指引與工具；列拿掉之後來源撤掉，新 thread 兩樣都沒有', async () => {
      const one = await boot();
      const mounted = await one.list(PLAN_ROW({ guidance: GUIDANCE, startActive: true }));
      expect(mounted.dropped).toEqual([]);
      await until(
        'plan-mode 在內核判 Active',
        () => one.composition.log().includes('plan-mode Loading → Active'),
        () => `${one.composition.log()}\n${one.logs.join('\n')}`,
      );
      expect(one.root.tree.kernelThreadSources('plan-mode')).toBe(1);
      const assembly = await one.root.boot('serve', { plugins: mounted.plugins });
      const before = await oneStep(assembly, mounted, 'thread-a');
      expect(JSON.stringify(before.prompts[0])).toContain(GUIDANCE);
      expect(before.boundToolNames).toContain(EXIT_PLAN_MODE_TOOL_NAME);

      const removed = await one.list('[]\n');
      expect(removed.dropped).toEqual([]);
      await until(
        'plan-mode 收掉',
        () => one.logs.some((line) => line.includes('收掉 plan-mode')),
        () => `${one.composition.log()}\n${one.logs.join('\n')}`,
      );
      expect(one.root.tree.kernelThreadSources('plan-mode')).toBe(0);
      expect(one.root.tree.kernelTools('plan-mode')).toEqual([]);
      expect(one.root.tree.kernelRegistrations('plan-mode').commands).toEqual([]);
      const after = await oneStep(assembly, removed, 'thread-b');
      expect(JSON.stringify(after.prompts[0])).not.toContain(GUIDANCE);
      expect(after.boundToolNames).not.toContain(EXIT_PLAN_MODE_TOOL_NAME);
    });
  },
);
