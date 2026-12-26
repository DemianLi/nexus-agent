/**
 * MCP server 一直反問時，client 的輪數上限：兩個 agent loop、沒有人可問、系統代答、真人回答各走一次，
 * server 是真的 stdio 子行程，量它收到幾次 `tools/call`。
 *
 * 上限是 10 輪。`native` 在行程內接著送下一輪，停下時 server 收到 11 次；`langgraph` 每次接回從第一輪重送，
 * 收到 1＋2＋…＋11＝66 次。
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySaver } from '@langchain/langgraph';
import { createHostServicesPlugin, SessionRegistry } from '@nexus/core';
import type { AgentLoopKind, SessionEvent } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';
import { createNexusAgent } from './agent-factory.js';
import { shippedPlugins } from './fixtures.js';
import { mcpRows, stdioConnection } from './mcp-rows.fixture.js';
import { toAgentInvocation } from './messages.js';
import { ScriptedChatModel } from './scripted-model.js';
import { ThreadPump } from './thread-pump.js';

const SERVER = fileURLToPath(
  new URL('../../../packages/nexus-plugin-mcp/src/endless-ask-server.ts', import.meta.url),
);
const LOOPS: readonly AgentLoopKind[] = ['langgraph', 'native'];
const STOPPED = 'MCP tool "keep_asking" on server "srv" still asked for input after 10 rounds';

const shipped = await shippedPlugins();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function build(loop: AgentLoopKind, args: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-mcp-rounds-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'calls');
  const model = new ScriptedChatModel({
    turns: [
      { content: '問', toolCalls: [{ name: 'mcp__srv__keep_asking', args }] },
      { content: '收工' },
    ],
  });
  const built = await createNexusAgent({
    model,
    agentLoop: loop,
    checkpointer: new MemorySaver(),
    plugins: [
      createHostServicesPlugin({ channel: { kind: 'human' } }, 'round-limit-test-channel'),
      ...shipped,
      ...(await mcpRows({
        serverName: 'srv',
        approval: { default: 'allow' },
        connection: stdioConnection(SERVER, { ENDLESS_ASK_CALLS_FILE: file }),
      })),
    ],
  });
  cleanups.push(() => built.dispose());
  const calls = () => readFileSync(file, 'utf8').split('\n').length - 1;
  return { built, model, calls };
}

/** 經 `ThreadPump` 跑一輪，回會話日誌。 */
async function pumped(loop: AgentLoopKind, args: Record<string, unknown>) {
  const { built, model, calls } = await build(loop, args);
  const pump = new ThreadPump(built.agent, `rounds-${String(Math.random())}`);
  const detach = built.attachSession(pump.sessions);
  cleanups.push(detach);
  await pump.submit({ kind: 'message', text: '開工' });
  await pump.whenIdle();
  return { pump, model, calls, events: (): readonly SessionEvent[] => pump.sessions.root.events };
}

const dataOf = (events: readonly SessionEvent[], type: SessionEvent['type']) =>
  events
    .filter((event) => event.type === type)
    .map((event) => event.data as Record<string, unknown>);

/** 停下之後不再有新的 `tools/call`。 */
async function expectSettled(calls: () => number, expected: number): Promise<void> {
  expect(calls()).toBe(expected);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(calls()).toBe(expected);
}

describe('server 一直反問：停在第 10 輪', () => {
  it('native，沒有人可以問（invoke）', async () => {
    const { built, model, calls } = await build('native', { mode: 'form' });
    cleanups.push(built.attachSession(new SessionRegistry('rounds-invoke')));
    const out = (await built.agent.invoke(toAgentInvocation('開工') as never, {
      configurable: { thread_id: 'rounds-invoke' },
    })) as { messages: { content: unknown; status?: string; tool_call_id?: string }[] };
    const result = out.messages.find((message) => message.tool_call_id !== undefined);
    expect(result?.status).toBe('error');
    expect(String(result?.content)).toContain(STOPPED);
    expect(model.prompts).toHaveLength(2);
    await expectSettled(calls, 11);
  }, 60_000);

  it.each([
    ['native', 11],
    ['langgraph', 66],
  ] as const)(
    '%s，網址題由系統代答',
    async (loop, expected) => {
      const { pump, events, calls, model } = await pumped(loop, { mode: 'url' });
      expect(pump.pendings).toHaveLength(0);
      expect(dataOf(events(), 'interrupt/system-answered')).toHaveLength(10);
      const results = dataOf(events(), 'tool/result');
      expect(results).toHaveLength(1);
      expect(results[0]?.['isError']).toBe(true);
      expect(JSON.stringify(results[0])).toContain(STOPPED.replaceAll('"', '\\"'));
      expect(model.prompts).toHaveLength(2);
      expect(events().map((event) => event.type)).not.toContain('turn/failed');
      await expectSettled(calls, expected);
    },
    60_000,
  );
});

describe('真人回答的多步表單', () => {
  it.each(LOOPS)(
    '%s：剛好問滿 10 輪、每輪都接受，最後一輪給結果',
    async (loop) => {
      const { pump, events, calls } = await pumped(loop, { mode: 'form', rounds: 10 });
      let answered = 0;
      while (pump.pendings.length > 0 && answered < 20) {
        await pump.submit({
          kind: 'resume',
          interruptId: pump.pendings[0]!.interruptId,
          response: { answers: [{ id: 'step/ok', selected: ['是'] }] },
        });
        await pump.whenIdle();
        answered += 1;
      }
      expect(answered).toBe(10);
      const results = dataOf(events(), 'tool/result');
      expect(results).toHaveLength(1);
      expect(results[0]?.['isError']).not.toBe(true);
      expect(JSON.stringify(results[0])).toContain('問完 10 輪');
      expect(calls()).toBe(loop === 'native' ? 11 : 66);
    },
    120_000,
  );
});
