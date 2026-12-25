/**
 * **停止與 `agent/pre-step` 的先後：已中止的一輪收成被中止、那一步不叫模型，兩個 loop 一樣**。
 *
 * 停止的時機有兩種：一位 `agent/pre-step` 監聽者被叫時送停止、等這一步的 signal 中止才往下交；或工具本體跑著時送停止。組裝是真的
 * `createNexusAgent` 接 pump，同 `turn-cancel.test.ts`。
 *
 * 判準看日誌：中止那一步的請求快照（`request/system`、`request/header`）與起訖（`model/start`、`model/end`）一顆都不寫。
 * 只拿掉 `model/start` 的話，留下的請求快照等不到它的 `model/start`，日誌關係檢查會報 `request-without-model-start`。
 *
 * @module
 */

import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { createSessionRelationshipChecker } from '@nexus/core';
import type { PluginEntry, SessionEvent } from '@nexus/core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';
import { ThreadPump } from './thread-pump.js';

type Loop = 'langgraph' | 'native';

/** 中止那一步不該寫的四顆。 */
const STEP_EVENTS = ['request/system', 'request/header', 'model/start', 'model/end'] as const;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 組一份：上了膛的監聽者在下一次 pre-step 送停止、等 signal 中止，再往下交。 */
async function assemble(loop: Loop) {
  const model = new ScriptedChatModel({ turns: [{ content: '第二句收到。' }] });
  const control: { armed: boolean; pump?: ThreadPump } = { armed: false };
  const stopper: PluginEntry = {
    plugin: {
      name: 'pre-step-stopper',
      apply(registry) {
        registry.events.on('agent/pre-step', async (payload, next) => {
          if (!control.armed) return next();
          control.armed = false;
          control.pump?.cancel();
          await new Promise<void>((resolve) => {
            if (payload.signal.aborted) resolve();
            else payload.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return next();
        });
      },
    },
  };
  const built = await createNexusAgent({
    model,
    checkpointer: new MemorySaver(),
    agentLoop: loop,
    plugins: [stopper],
  });
  const pump = new ThreadPump(built.agent, `pre-step-abort-${loop}`);
  control.pump = pump;
  const detach = built.attachSession(pump.sessions);
  cleanups.push(async () => {
    detach();
    await built.dispose();
  });
  return {
    model,
    pump,
    arm: () => {
      control.armed = true;
    },
    armed: () => control.armed,
    log: (): readonly SessionEvent[] => pump.sessions.root.events,
  };
}

const typesOf = (events: readonly SessionEvent[]) => events.map((event) => event.type);

/** 從頭餵一遍日誌關係檢查，回所有違規的規則名。 */
function violationsOf(events: readonly SessionEvent[]): string[] {
  const checker = createSessionRelationshipChecker();
  return events.flatMap((event) => checker.accept(event).map((violation) => violation.rule));
}

describe('pre-step 期間按停止', () => {
  it.each(['native', 'langgraph'] as const)(
    '%s：那一步的請求快照與起訖一顆都不寫，模型沒被叫；下一輪照常，快照記在那一次',
    async (loop: Loop) => {
      const run = await assemble(loop);
      run.arm();
      await run.pump.submit({ kind: 'message', text: '說句話' });
      expect(run.armed()).toBe(false);

      const stopped = run.log();
      expect(stopped.at(-1)).toMatchObject({
        type: 'turn/end',
        data: { reason: { kind: 'aborted', cause: { kind: 'user' } } },
      });
      for (const type of STEP_EVENTS) expect(typesOf(stopped)).not.toContain(type);
      expect(run.model.prompts).toHaveLength(0);
      expect(violationsOf(stopped)).toEqual([]);

      // 同一份組裝不中止時，四顆都寫：上面的「沒有」不是因為這份組裝本來就不寫。
      const before = stopped.length;
      await run.pump.submit({ kind: 'message', text: '再說一次' });
      const resumed = run.log().slice(before);
      for (const type of STEP_EVENTS) expect(typesOf(resumed)).toContain(type);
      expect(resumed.at(-1)).toMatchObject({ type: 'turn/end', data: {} });
      expect(run.model.prompts).toHaveLength(1);
      expect(violationsOf(run.log())).toEqual([]);
    },
    30000,
  );

});

/** 監聽者在每一次被叫時的作為；`undefined` 是往下交。 */
type Listener = (context: {
  readonly call: number;
  readonly signal: AbortSignal;
  readonly stop: () => void;
}) => Promise<boolean> | boolean;

interface Scenario {
  readonly turns: readonly ScriptedTurn[];
  /** 回 `true` 表示這一次回 `reject`。 */
  readonly listener: Listener;
  readonly repeatReminder?: boolean;
  /** 工具本體第幾次跑的時候按停止。 */
  readonly stopAtToolCall?: number;
}

const unhandled: unknown[] = [];
const recordUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeAll(() => {
  process.on('unhandledRejection', recordUnhandled);
});
afterAll(() => {
  process.off('unhandledRejection', recordUnhandled);
});

/** 跑一輪，回 root 日誌、監聽者被叫的次數與模型被叫的次數。 */
async function runOnce(loop: Loop, scenario: Scenario) {
  const model = new ScriptedChatModel({ turns: scenario.turns });
  const control: { pump?: ThreadPump; listened: number; worked: number } = {
    listened: 0,
    worked: 0,
  };
  const stop = (): void => {
    control.pump?.cancel();
  };
  const plugin: PluginEntry = {
    plugin: {
      name: 'pre-step-scenario',
      apply(registry) {
        registry.events.on('agent/pre-step', async (payload, next) => {
          control.listened += 1;
          const reject = await scenario.listener({
            call: control.listened,
            signal: payload.signal,
            stop,
          });
          return reject ? { kind: 'reject' as const, reason: '測試：擋下' } : next();
        });
        registry.tools.register(
          tool(
            () => {
              control.worked += 1;
              if (control.worked === scenario.stopAtToolCall) stop();
              return '做好了';
            },
            { name: 'work', description: '做事。', schema: z.object({}) },
          ),
        );
        registry.subagents.register({ name: 'worker', description: '幹活的。' });
      },
    },
  };
  const built = await createNexusAgent({
    model,
    checkpointer: new MemorySaver(),
    agentLoop: loop,
    plugins: [plugin],
    ...(scenario.repeatReminder !== true && { repeatReminder: false as const }),
  });
  const pump = new ThreadPump(built.agent, 'pre-step-abort');
  control.pump = pump;
  const detach = built.attachSession(pump.sessions);
  cleanups.push(async () => {
    detach();
    await built.dispose();
  });
  await pump.submit({ kind: 'message', text: '做事' });
  return {
    events: pump.sessions.root.events as readonly SessionEvent[],
    listened: control.listened,
    worked: control.worked,
    prompts: model.prompts.length,
  };
}

const VOLATILE_KEYS = new Set(['id', 'messageId', 'callId', 'toolCallId', 'tool_call_id', 'time']);

/** 拿掉 id 與時間後的日誌，兩個 loop 拿它逐項比。 */
function comparable(events: readonly SessionEvent[]): unknown {
  return JSON.parse(
    JSON.stringify(events, (key, value: unknown) =>
      VOLATILE_KEYS.has(key) || /(At|Ms|Id)$/.test(key) ? undefined : value,
    ),
  );
}

/** 兩個 loop 各跑一次，日誌要相同；回兩份結果給各自斷言。 */
async function runBoth(scenario: Scenario) {
  const native = await runOnce('native', scenario);
  const langgraph = await runOnce('langgraph', scenario);
  expect(comparable(native.events)).toEqual(comparable(langgraph.events));
  return [native, langgraph];
}

const ABORTED_END = { reason: { kind: 'aborted', cause: { kind: 'user' } } };

const countOf = (events: readonly SessionEvent[], type: string) =>
  typesOf(events).filter((each) => each === type).length;

/** 中止的那一步沒寫東西：四顆的顆數等於之前叫過模型的次數。 */
function expectNoStepAfter(events: readonly SessionEvent[], modelCalls: number): void {
  for (const type of ['model/start', 'model/end'] as const) {
    expect(countOf(events, type)).toBe(modelCalls);
  }
  for (const type of ['request/system', 'request/header'] as const) {
    expect(countOf(events, type)).toBeLessThanOrEqual(modelCalls);
  }
}

const WORK: ScriptedTurn = { content: '動手。', toolCalls: [{ name: 'work', args: {} }] };

/** 第一次 pre-step 期間按停止，等 signal 中止才回。 */
const stopDuringPreStep =
  (reject: boolean): Listener =>
  async ({ call, signal, stop }) => {
    if (call !== 1) return false;
    stop();
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return reject;
  };

/** 第二次起（工具跑完之後）一律回 `reject`。 */
const rejectFromSecond: Listener = ({ call }) => call >= 2;

describe('pre-step 與停止的先後：兩個 loop 的日誌相同', () => {
  it('pre-step 期間按停止、監聽者之後回 reject：收成被中止', async () => {
    for (const run of await runBoth({ turns: [], listener: stopDuringPreStep(true) })) {
      expect(run.events.at(-1)).toMatchObject({ type: 'turn/end', data: ABORTED_END });
      for (const type of STEP_EVENTS) expect(typesOf(run.events)).not.toContain(type);
      expect(run.prompts).toBe(0);
      expect(violationsOf(run.events)).toEqual([]);
    }
  }, 30000);

  it('工具跑到一半按停止、監聽者下一次會回 reject：不派 pre-step，收成被中止', async () => {
    const scenario = { turns: [WORK], listener: rejectFromSecond, stopAtToolCall: 1 };
    for (const run of await runBoth(scenario)) {
      expect(run.listened).toBe(1);
      expect(run.events.at(-1)).toMatchObject({ type: 'turn/end', data: ABORTED_END });
      expectNoStepAfter(run.events, 1);
      expect(run.prompts).toBe(1);
      expect(violationsOf(run.events)).toEqual([]);
    }
  }, 30000);

  it('同上、第三次相同呼叫時按停止：收尾前照樣記那一則重複提醒', async () => {
    const scenario = {
      turns: [WORK, WORK, WORK],
      listener: (({ call }) => call >= 4) satisfies Listener,
      repeatReminder: true,
      stopAtToolCall: 3,
    };
    for (const run of await runBoth(scenario)) {
      expect(run.listened).toBe(3);
      expect(run.events.at(-1)).toMatchObject({ type: 'turn/end', data: ABORTED_END });
      const reminders = run.events.filter(
        (event) =>
          event.type === 'user/message' &&
          (event.data as { source?: { kind?: string } }).source?.kind === 'plugin',
      );
      expect(reminders).toHaveLength(1);
      expectNoStepAfter(run.events, 3);
      expect(run.prompts).toBe(3);
      expect(violationsOf(run.events)).toEqual([]);
    }
  }, 30000);

  it('沒按停止、監聽者回 reject：照舊收成被擋下', async () => {
    for (const run of await runBoth({ turns: [WORK], listener: rejectFromSecond })) {
      expect(run.events.at(-1)).toMatchObject({
        type: 'turn/end',
        data: { reason: { kind: 'blocked' } },
      });
      expect(run.prompts).toBe(1);
      expect(violationsOf(run.events)).toEqual([]);
    }
  }, 30000);

  it('工具在前景子代理裡跑到一半按停止：收成被中止，沒有沒人接的 rejection', async () => {
    const delegate: ScriptedTurn = {
      content: '委派。',
      toolCalls: [{ name: 'task', args: { description: '幹活', subagent_type: 'worker' } }],
    };
    const scenario = { turns: [delegate, WORK], listener: rejectFromSecond, stopAtToolCall: 1 };
    for (const run of await runBoth(scenario)) {
      expect(run.worked).toBe(1);
      expect(run.listened).toBe(1);
      expect(run.events.at(-1)).toMatchObject({ type: 'turn/end', data: ABORTED_END });
      expect(run.prompts).toBe(2);
      expect(violationsOf(run.events)).toEqual([]);
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  }, 30000);
});
