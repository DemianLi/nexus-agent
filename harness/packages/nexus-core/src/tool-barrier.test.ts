/**
 * 屏障記住做完的結果（子圖接回時同一顆 task 會再進來）的邊界：鑰匙重複、訊息沒有 id、紀錄超過上限。
 * 產品路徑在 `apps/harness/src/subagent-resume.test.ts`。這裡直接打 `wrapToolCall`：走圖的話 state 裡的訊息一定有 id。
 */

import { ToolMessage } from '@langchain/core/messages';
import { GraphInterrupt } from '@langchain/langgraph';
import { describe, expect, it } from 'vitest';

import { createToolBarrierMiddleware } from './tool-barrier.js';

type Barrier = ReturnType<typeof createToolBarrierMiddleware>;

/** 一步兩顆（`r1`、`r2`），跑在子圖 `agent` 裡的第 `step` 步。 */
function stepOf(barrier: Barrier, agent: string, step: string, messageId?: string) {
  const message = {
    ...(messageId !== undefined && { id: messageId }),
    tool_calls: [{ id: 'r1' }, { id: 'r2' }],
  };
  const enter = async (callId: 'r1' | 'r2', body: () => ToolMessage): Promise<unknown> =>
    barrier.wrapToolCall!(
      {
        toolCall: { id: callId, name: 'write_file', args: {} },
        tool: undefined,
        state: { messages: [message] },
        runtime: { configurable: { checkpoint_ns: `tools:${agent}|tools:${step}-${callId}` } },
      } as never,
      (async () => body()) as never,
    );
  const result = (callId: string, text: string) =>
    new ToolMessage({ content: text, tool_call_id: callId });
  return {
    /** `r1` 做完、`r2` 中斷。 */
    async interruptAtSecond(text: string): Promise<void> {
      await enter('r1', () => result('r1', text));
      await expect(
        enter('r2', () => {
          throw new GraphInterrupt([]);
        }),
      ).rejects.toBeInstanceOf(GraphInterrupt);
    },
    /** 接回時 `r1` 再進來：回它拿到的內容；`ran` 是本體有沒有又跑一次。 */
    async replayFirst(): Promise<{ content: unknown; ran: boolean }> {
      let ran = false;
      const got = (await enter('r1', () => {
        ran = true;
        return result('r1', '又跑了一次');
      })) as ToolMessage;
      return { content: got.content, ran };
    },
    /** `r2` 接回後做完。 */
    finishSecond: () => enter('r2', () => result('r2', 'r2')),
  };
}

describe('屏障：接回時交回做完的結果', () => {
  it('兩個子代理、呼叫 id 相同、訊息沒有 id：各自拿到自己的結果', async () => {
    const barrier = createToolBarrierMiddleware();
    const first = stepOf(barrier, 'A', 's1');
    const second = stepOf(barrier, 'B', 's1');
    await first.interruptAtSecond('A 的');
    await second.interruptAtSecond('B 的');
    expect(await first.replayFirst()).toEqual({ content: 'A 的', ran: false });
    expect(await second.replayFirst()).toEqual({ content: 'B 的', ran: false });
  });

  it('同一個子代理的下一步重用了呼叫 id、訊息沒有 id：照跑，接回時拿自己這一步的結果', async () => {
    const barrier = createToolBarrierMiddleware();
    const earlier = stepOf(barrier, 'A', 's1');
    await earlier.interruptAtSecond('第一步');
    await earlier.finishSecond();
    const later = stepOf(barrier, 'A', 's2');
    await later.interruptAtSecond('第二步');
    expect(await later.replayFirst()).toEqual({ content: '第二步', ran: false });
  });

  it('另一顆先做完、整步紀錄齊了之後才進來的已完成呼叫，仍拿到舊結果', async () => {
    const step = stepOf(createToolBarrierMiddleware(), 'A', 's1', 'm1');
    await step.interruptAtSecond('舊的');
    await step.finishSecond();
    expect(await step.replayFirst()).toEqual({ content: '舊的', ran: false });
  });

  it('沒中斷過的步做完就刪紀錄：同一顆 task 再進來照跑', async () => {
    const step = stepOf(createToolBarrierMiddleware(), 'A', 's1', 'm1');
    await step.replayFirst();
    await step.finishSecond();
    expect((await step.replayFirst()).ran).toBe(true);
  });

  it('停在中斷上的步超過 256 筆：最舊那一步的紀錄被丟掉，接回時再跑一次', async () => {
    const barrier = createToolBarrierMiddleware();
    const steps = Array.from({ length: 257 }, (_, at) => stepOf(barrier, 'A', `s${at}`, `m${at}`));
    for (const [at, step] of steps.entries()) await step.interruptAtSecond(`第 ${at} 步`);
    expect((await steps[1]!.replayFirst()).ran).toBe(false);
    expect((await steps[0]!.replayFirst()).ran).toBe(true);
  });

  it('超過上限時先丟全部做完的紀錄，還停著的那一步留得住', async () => {
    const barrier = createToolBarrierMiddleware();
    const waiting = stepOf(barrier, 'A', 'waiting', 'waiting');
    await waiting.interruptAtSecond('還在等');
    for (let at = 0; at < 256; at += 1) {
      const step = stepOf(barrier, 'A', `s${at}`, `m${at}`);
      await step.interruptAtSecond('x');
      await step.finishSecond();
    }
    expect(await waiting.replayFirst()).toEqual({ content: '還在等', ran: false });
  });
});

it('沒有 checkpoint_ns 的兩顆呼叫：各自執行，不拿別顆的結果', async () => {
  const barrier = createToolBarrierMiddleware();
  const message = { id: 'm1', tool_calls: [{ id: 'r1' }, { id: 'r2' }] };
  const enter = async (callId: string): Promise<unknown> =>
    (
      (await barrier.wrapToolCall!(
        {
          toolCall: { id: callId, name: 'write_file', args: {} },
          tool: undefined,
          state: { messages: [message] },
          runtime: { configurable: {} },
        } as never,
        (async () => new ToolMessage({ content: callId, tool_call_id: callId })) as never,
      )) as ToolMessage
    ).content;
  expect([await enter('r1'), await enter('r2')]).toEqual(['r1', 'r2']);
});

it('接回時照原順序再送一次寫入；跑完把原本的 `__pregel_send` 換回去', async () => {
  const barrier = createToolBarrierMiddleware();
  const message = { id: 'm1', tool_calls: [{ id: 'r1' }, { id: 'r2' }] };
  const enter = async (body: (send: (writes: unknown) => void) => void): Promise<unknown[]> => {
    const sent: unknown[] = [];
    const send = (writes: unknown): void => void sent.push(writes);
    const configurable = { checkpoint_ns: 'tools:A|tools:s1-r1', __pregel_send: send };
    await barrier.wrapToolCall!(
      {
        toolCall: { id: 'r1', name: 'write_file', args: {} },
        tool: undefined,
        state: { messages: [message] },
        runtime: { configurable },
      } as never,
      (async () => {
        body(configurable.__pregel_send);
        return new ToolMessage({ content: 'r1', tool_call_id: 'r1' });
      }) as never,
    );
    expect(configurable.__pregel_send).toBe(send);
    return sent;
  };
  const writes = [[['files', '甲']], [['files', '乙']]];
  expect(await enter((send) => writes.forEach(send))).toEqual(writes);
  expect(await enter(() => expect.unreachable())).toEqual(writes);
});

it.each([
  ['configurable 沒有 __pregel_send', { configurable: { checkpoint_ns: 'tools:A|tools:s1-r1' } }],
  ['連 configurable 都沒有', {}],
])('%s：照跑，不替它造一個送出口', async (_name, runtime) => {
  const barrier = createToolBarrierMiddleware();
  let inside: unknown = '沒跑';
  const got = (await barrier.wrapToolCall!(
    {
      toolCall: { id: 'r1', name: 'write_file', args: {} },
      tool: undefined,
      state: { messages: [{ id: 'm1', tool_calls: [{ id: 'r1' }, { id: 'r2' }] }] },
      runtime,
    } as never,
    (async () => {
      inside = (runtime as { configurable?: { __pregel_send?: unknown } }).configurable
        ?.__pregel_send;
      return new ToolMessage({ content: 'ok', tool_call_id: 'r1' });
    }) as never,
  )) as ToolMessage;
  expect([got.content, inside]).toEqual(['ok', undefined]);
});
