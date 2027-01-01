import type { Event } from '@nexus/wire';
import { describe, expect, test } from 'vitest';

import {
  createMockClient,
  MOCK_DEFAULT_REPLY,
  MOCK_HOST_TIMEOUT,
  MOCK_UNSUPPORTED,
} from './mock-client';
import type { NexusChatMock } from './mock-client';

/** 模擬模式的劇本 client：照劇本推的 frame 與交回的路徑。元件畫出來的樣子在真瀏覽器裡看過（PR 的截圖）。 */

type Data = Record<string, unknown>;

async function open(mock: NexusChatMock | undefined, hostTimeoutMs?: number) {
  const client = createMockClient(() => mock, hostTimeoutMs);
  const events = await client.openEvents('t');
  const seen: Event[] = [];
  const next = async (predicate: (event: Event, data: Data) => boolean): Promise<Data> => {
    for (;;) {
      const { value } = await events.next();
      if (value === undefined) throw new Error('下行結束了');
      seen.push(value);
      const data = (value.params as { data: Data }).data;
      if (predicate(value, data)) return data;
    }
  };
  return { client, next, seen };
}

const isEvent = (method: string, event: string) => (frame: Event, data: Data) =>
  frame.method === method && data.event === event;
const isInterrupt = (frame: Event) => frame.method === 'input.requested';

describe('createMockClient', () => {
  test('結果不明的步驟被取消：不續跑', async () => {
    const { client, next, seen } = await open({
      turns: [[{ unknownOutcome: { question: 'q', items: [] } }], [{ say: '下一句' }]],
    });
    await client.runStart('t', '嗨');
    await next(isInterrupt);
    await client.runCancel('t');
    await client.runStart('t', '再來');
    await next(isEvent('messages', 'content-block-delta'));
    const running = seen.filter((event) =>
      isEvent('lifecycle', 'running')(event, (event.params as { data: Data }).data),
    );
    // 兩句各一顆開跑；取消掉的那一步不再多一顆。
    expect(running).toHaveLength(2);
  });

  test('結果不明的步驟：出那一種中斷，答了才往下走', async () => {
    const { client, next } = await open({
      turns: [[{ unknownOutcome: { question: 'q', items: [] } }, { say: '好' }]],
    });
    await client.runStart('t', '嗨');
    const asked = await next(isInterrupt);
    expect(asked.payload).toEqual({ kind: 'unknown_outcome', question: 'q', items: [] });
    // 還沒答：下一步不能已經出來。
    let early = false;
    const waiting = next(isEvent('lifecycle', 'running')).then((data) => ((early = true), data));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(early).toBe(false);
    await client.inputRespond('t', {
      namespace: [],
      interrupt_id: asked.interrupt_id as string,
      response: {},
    });
    await waiting;
    const delta = await next(isEvent('messages', 'content-block-delta'));
    expect(delta.delta).toEqual({ type: 'text-delta', text: '好' });
  });

  test('回覆：領走那一句，畫一則回覆，這一輪收尾', async () => {
    const { client, next } = await open({ turns: [[{ say: '你好' }]] });
    await client.runStart('t', '嗨');
    const claimed = await next(
      (frame, data) => frame.method === 'custom' && 'claimed' in (data.payload as Data),
    );
    expect((claimed.payload as Data).claimed).toMatchObject({ text: '嗨' });
    const delta = await next(isEvent('messages', 'content-block-delta'));
    expect(delta.delta).toEqual({ type: 'text-delta', text: '你好' });
    await next(isEvent('lifecycle', 'completed'));
  });

  test('劇本用完回預設的一句', async () => {
    const { client, next } = await open(undefined);
    await client.runStart('t', '嗨');
    const delta = await next(isEvent('messages', 'content-block-delta'));
    expect(delta.delta).toEqual({ type: 'text-delta', text: MOCK_DEFAULT_REPLY });
  });

  test('宿主頁工具：先核准，再交給宿主頁，結果畫在工具卡上', async () => {
    const { client, next } = await open({
      reply: ({ text, context, hostTools }) => [
        { tool: 'focus_device', args: { id: `${text}|${context}|${hostTools.join()}` } },
      ],
    });
    await client.runStart('t', 'B-07', {
      context: { label: 'A-12' },
      hostTools: [{ name: 'focus_device', description: 'd', parameters: { type: 'object' } }],
    });
    const started = await next(isEvent('tools', 'tool-started'));
    expect(started).toMatchObject({ tool_name: 'page__focus_device' });
    const approval = await next(isInterrupt);
    expect(approval.payload).toMatchObject({
      actionRequests: [{ name: 'page__focus_device', args: { id: 'B-07|A-12|focus_device' } }],
    });
    await client.inputRespond('t', {
      namespace: [],
      interrupt_id: approval.interrupt_id as string,
      response: { decisions: [{ type: 'approve' }] },
    });
    const host = await next(isInterrupt);
    expect(host.payload).toEqual({
      kind: 'host_tool',
      name: 'focus_device',
      args: { id: 'B-07|A-12|focus_device' },
    });
    expect(
      await client.inputRespond('t', {
        namespace: [],
        interrupt_id: host.interrupt_id as string,
        response: { ok: true, result: { focused: 'B-07' } },
      }),
    ).toMatchObject({ type: 'success' });
    const finished = await next(isEvent('tools', 'tool-finished'));
    expect(finished).toMatchObject({ message: '{"focused":"B-07"}' });
    expect(finished.failed).toBeUndefined();
    await next(isEvent('lifecycle', 'completed'));
  });

  test('宿主頁 fail：工具卡標失敗、帶原因', async () => {
    const { client, next } = await open({
      turns: [[{ tool: 'focus_device', args: { id: 'X' }, approval: false }]],
    });
    await client.runStart('t', '轉');
    const host = await next(isInterrupt);
    await client.inputRespond('t', {
      namespace: [],
      interrupt_id: host.interrupt_id as string,
      response: { ok: false, error: '沒有設備 X' },
    });
    expect(await next(isEvent('tools', 'tool-finished'))).toMatchObject({
      failed: true,
      message: '沒有設備 X',
    });
  });

  test('拒絕核准：不交給宿主頁，工具卡標失敗', async () => {
    const { client, next, seen } = await open({ turns: [[{ tool: 'focus_device' }]] });
    await client.runStart('t', '轉');
    const approval = await next(isInterrupt);
    await client.inputRespond('t', {
      namespace: [],
      interrupt_id: approval.interrupt_id as string,
      response: { decisions: [{ type: 'reject' }] },
    });
    expect(await next(isEvent('tools', 'tool-finished'))).toMatchObject({ failed: true });
    await next(isEvent('lifecycle', 'completed'));
    expect(seen.filter(isInterrupt)).toHaveLength(1);
  });

  test('不認得的中斷回錯誤；不支援的方法說模擬模式不支援', async () => {
    const { client } = await open(undefined);
    expect(
      await client.inputRespond('t', { namespace: [], interrupt_id: 'nope', response: {} }),
    ).toMatchObject({ type: 'error' });
    expect(await client.uploadFile('t', new Blob(['x']) as File)).toMatchObject({
      message: MOCK_UNSUPPORTED,
    });
  });

  test('宿主頁沒在期限內交回：工具卡標失敗，這一輪照跑完', async () => {
    const { client, next } = await open(
      { turns: [[{ tool: 'focus_device', approval: false }, { say: '後面' }]] },
      10,
    );
    await client.runStart('t', '轉');
    const host = await next(isInterrupt);
    expect(await next(isEvent('tools', 'tool-finished'))).toMatchObject({
      failed: true,
      message: MOCK_HOST_TIMEOUT,
    });
    await next(isEvent('lifecycle', 'completed'));
    expect(
      await client.inputRespond('t', {
        namespace: [],
        interrupt_id: host.interrupt_id as string,
        response: { ok: true, result: 1 },
      }),
    ).toMatchObject({ type: 'error' });
  });

  test('停止：等著的工具收掉，這一輪以 aborted 收尾，不再往下走', async () => {
    const { client, next, seen } = await open({
      reply: () => [{ tool: 'focus_device', approval: false }, { say: '不該出現' }],
    });
    await client.runStart('t', '轉');
    await next(isInterrupt);
    await client.runCancel('t');
    expect(await next(isEvent('lifecycle', 'completed'))).toMatchObject({ aborted: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await client.runStart('t', '再一次');
    await next(isInterrupt);
    expect(
      seen.some(
        (frame) => frame.method === 'messages' && JSON.stringify(frame.params).includes('不該出現'),
      ),
    ).toBe(false);
  });
});
