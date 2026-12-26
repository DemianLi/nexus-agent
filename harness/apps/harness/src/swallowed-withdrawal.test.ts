/**
 * **工具把收回的拒絕接住之後，這顆呼叫仍然只有收回那一側寫的那一筆結果**。
 *
 * 外掛工具常見的 try/catch 會把 {@link isHumanInputWithdrawn | 收回的拒絕} 接住，改成正常回傳或拋別的錯。收回（停止、收線）與判成
 * 卡死之後，晚到的結果不記進日誌、不進對話，排在後面的工具不起跑。
 *
 * 工具不用 `tool()` 包：它自己會替呼叫接中止，看到的可能是另一種拒絕。斷言一律等工具本體真的落定之後。
 *
 * @module
 */

import { ToolMessage } from '@langchain/core/messages';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { interrupt } from '@langchain/langgraph';
import { humanInputOf, TOOL_OUTCOME_UNKNOWN } from '@nexus/core';
import type { PluginEntry, SessionEvent } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createNexusAgent } from './agent-factory.js';
import { PrunedMemorySaver } from './pruned-memory-saver.js';
import { ScriptedChatModel, type ScriptedTurn } from './scripted-model.js';
import { ThreadPump } from './thread-pump.js';
import { namesOf } from './fixtures.js';

type Loop = 'langgraph' | 'native';
/** 接住之後做什麼。 */
type Style = 'return' | 'late' | 'throw' | 'rethrow';

const LOOPS = ['langgraph', 'native'] as const;
const STYLES = ['return', 'late', 'throw'] as const;
const SWALLOWED = '吞掉了';
const BEFORE_TEXT = '前面那顆做完';
const ABORTED = 'Error: tool call aborted before dispatch';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Probe {
  /** `after` 的本體進來幾次。 */
  after: number;
  /** 吞掉拒絕的那顆本體落定。 */
  readonly settled: Promise<void>;
  markSettled(): void;
  /** 接住拒絕的那一刻叫。 */
  onCaught?: () => void;
}

function newProbe(): Probe {
  let markSettled!: () => void;
  const settled = new Promise<void>((resolve) => (markSettled = resolve));
  return { after: 0, settled, markSettled };
}

function raw(name: string, func: (config: unknown) => Promise<string>): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name,
    description: name,
    schema: z.object({}),
    func: (_input, _runManager, config) => func(config),
  });
}

function plugin(probe: Probe, style: Style): PluginEntry {
  const swallow = async (wait: () => Promise<unknown>): Promise<string> => {
    try {
      try {
        await wait();
      } catch (error) {
        probe.onCaught?.();
        if (style === 'rethrow') throw error;
        if (style === 'late') await new Promise((resolve) => setTimeout(resolve, 30));
        if (style === 'throw') throw new Error('別的錯');
        return SWALLOWED;
      }
      return '問到答案';
    } finally {
      probe.markSettled();
    }
  };
  return {
    plugin: {
      name: 'swallowed-withdrawal',
      apply(registry) {
        registry.tools.register(
          raw('asker', (config) =>
            swallow(async () => {
              const human = humanInputOf(config);
              return human === undefined ? interrupt({ q: '可以嗎' }) : human.ask({ q: '可以嗎' });
            }),
          ),
        );
        registry.tools.register(
          raw('idler', (config) =>
            swallow(() => humanInputOf(config)!.idle(new Promise<string>(() => {}))),
          ),
        );
        registry.tools.register(raw('before', async () => BEFORE_TEXT));
        registry.tools.register(
          raw('after', async () => {
            probe.after += 1;
            return '後面那顆做完';
          }),
        );
        registry.subagents.register({ name: 'worker', description: '幹活的。' });
      },
    },
  };
}

const calls = (...names: string[]): ScriptedTurn => ({
  content: '動手。',
  toolCalls: names.map((name) => ({ id: `id-${name}`, name, args: {} })),
});

async function assemble(loop: Loop, style: Style, turns: readonly ScriptedTurn[]) {
  const probe = newProbe();
  const model = new ScriptedChatModel({ turns });
  const built = await createNexusAgent({
    model,
    checkpointer: new PrunedMemorySaver(),
    agentLoop: loop,
    plugins: [plugin(probe, style)],
  });
  const threadId = `swallowed-${loop}-${style}`;
  const pump = new ThreadPump(built.agent, threadId);
  const detach = built.attachSession(pump.sessions);
  cleanups.push(async () => {
    detach();
    await built.dispose();
  });
  const log = (): readonly SessionEvent[] => pump.sessions.root.events;
  return { pump, probe, model, log, agent: built.agent, threadId };
}

type Run = Awaited<ReturnType<typeof assemble>>;

/** 晚到的寫入要有機會露面。 */
async function drained(run: Run): Promise<void> {
  await run.probe.settled;
  await run.pump.whenIdle();
  await new Promise((resolve) => setTimeout(resolve, 50));
}

/**
 * 送一句、按停止。native 停在提問上才按；`langgraph` 的 `interrupt()` 被接住就沒停下，改在接住的那一刻按。
 */
async function submitAndStop(loop: Loop, run: Run): Promise<void> {
  if (loop === 'langgraph') run.probe.onCaught = () => void run.pump.cancel();
  await run.pump.submit({ kind: 'message', text: '做' });
  await run.pump.whenIdle();
  if (loop === 'native') {
    expect(run.pump.awaitingInput).toBe(true);
    expect(run.pump.cancel()).toBe('withdrawn');
  }
  await drained(run);
}

function resultsOf(events: readonly SessionEvent[], callId: string): SessionEvent<'tool/result'>[] {
  return events.filter(
    (event): event is SessionEvent<'tool/result'> =>
      event.type === 'tool/result' && (event as SessionEvent<'tool/result'>).data.callId === callId,
  );
}

/** root 日誌：每顆記過 `tool/call` 的呼叫恰好一筆結果。 */
function expectOneResultEach(run: Run): void {
  for (const callId of namesOf(run.log()).keys()) {
    expect([callId, resultsOf(run.log(), callId).length]).toEqual([callId, 1]);
  }
}

function expectNothingAfterEnd(events: readonly SessionEvent[]): void {
  const end = events.findLastIndex(
    (event) => event.type === 'turn/end' || event.type === 'turn/failed',
  );
  expect(end).toBeGreaterThan(0);
  expect(events.slice(end + 1).map((event) => event.type)).toEqual([]);
}

async function replyOf(run: Run, callId: string): Promise<string[]> {
  const { messages } = (await run.agent.getState({ configurable: { thread_id: run.threadId } }))
    .values as { messages: unknown[] };
  return messages
    .filter(
      (message): message is ToolMessage =>
        ToolMessage.isInstance(message) && message.tool_call_id === callId,
    )
    .map((message) => String(message.content));
}

describe('按停止，工具把收回的拒絕接住', () => {
  it.each(LOOPS.flatMap((loop) => STYLES.map((style) => [loop, style] as const)))(
    '%s／%s：一筆結果，收尾事件之後沒有別的事件',
    async (loop, style) => {
      const run = await assemble(loop, style, [calls('asker'), { content: '收到。' }]);
      await submitAndStop(loop, run);

      expect(namesOf(run.log()).size).toBe(1);
      expectOneResultEach(run);
      expectNothingAfterEnd(run.log());
    },
  );

  it.each(STYLES)(
    'native／%s：排在後面的獨佔工具沒進去過，下一句模型看到的是被中止',
    async (style) => {
      const run = await assemble('native', style, [
        calls('before', 'asker', 'after'),
        { content: '好。' },
      ]);
      await submitAndStop('native', run);

      expect(run.probe.after).toBe(0);
      expectOneResultEach(run);
      expectNothingAfterEnd(run.log());

      await run.pump.submit({ kind: 'message', text: '再來' });
      await run.pump.whenIdle();
      const seen = run.model.lastPrompt.filter((message) => ToolMessage.isInstance(message));
      expect(seen.map((message) => String(message.content))).toEqual([
        BEFORE_TEXT,
        ABORTED,
        ABORTED,
      ]);
      expect(await replyOf(run, 'id-before')).toEqual([BEFORE_TEXT]);
      expect(resultsOf(run.log(), 'id-before')[0]?.data).toMatchObject({ isError: false });
    },
  );

  // 收回那一側只寫 root 日誌，子代理那份裡停在提問上的呼叫沒有結果；`rethrow` 是工具照契約往外拋的對照。
  it.each([...STYLES, 'rethrow'] as const)(
    'native／%s：在前景子代理裡，後面那顆也沒進去過',
    async (style) => {
      const run = await assemble('native', style, [
        {
          content: '委派。',
          toolCalls: [
            { id: 'id-task', name: 'task', args: { description: '幹活', subagent_type: 'worker' } },
          ],
        },
        calls('asker', 'after'),
        { content: '子代理收工。' },
        { content: '根收工。' },
      ]);
      await submitAndStop('native', run);

      expect(run.probe.after).toBe(0);
      const sub = run.pump.sessions.list().filter(({ address }) => address.kind !== 'root');
      expect(sub).toHaveLength(1);
      expect(resultsOf(sub[0]!.log.events, 'id-asker')).toEqual([]);
      expectOneResultEach(run);
      expectNothingAfterEnd(run.log());
    },
  );
});

describe('native：判成卡死，工具把拒絕接住', () => {
  it.each(['return', 'throw'] as const)('%s：一筆結果，是收尾那一側補的', async (style) => {
    const run = await assemble('native', style, [calls('idler', 'after'), { content: '不該走到' }]);
    await run.pump.submit({ kind: 'message', text: '做' }).catch(() => undefined);
    await drained(run);

    expect(run.probe.after).toBe(0);
    expectOneResultEach(run);
    expectNothingAfterEnd(run.log());
    expect(run.log().at(-1)?.type).toBe('turn/failed');
    expect(resultsOf(run.log(), 'id-idler')[0]?.data).toMatchObject({
      isError: true,
      error: { code: TOOL_OUTCOME_UNKNOWN },
    });
  });
});

describe('native：停在提問上收線，工具把拒絕接住', () => {
  it.each(STYLES)('%s：收線之後日誌不多任何一筆', async (style) => {
    const run = await assemble('native', style, [calls('asker', 'after'), { content: '不該走到' }]);
    await run.pump.submit({ kind: 'message', text: '做' });
    await run.pump.whenIdle();
    expect(run.pump.awaitingInput).toBe(true);
    const before = run.log().length;

    run.pump.close();
    await run.probe.settled;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(run.probe.after).toBe(0);
    expect(run.log().length).toBe(before);
  });
});
