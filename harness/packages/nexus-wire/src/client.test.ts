import { describe, expect, expectTypeOf, it } from 'vitest';
import { createWireClient } from './client.js';
import type { UplinkResult } from './client.js';
import { WIRE_CHANNELS, errorResponse, successResponse } from './protocol.js';
import { WireProtocolError } from './protocol-error.js';
import { WireRejectedError } from './rejected-error.js';
import { encodeSseFrame } from './sse.js';
import { UplinkTransportError } from './uplink-error.js';
import type { Event, WireErrorCode, WireErrorResponse } from './protocol.js';
import type {
  ThreadForkError,
  ThreadForkResult,
  ThreadRenameError,
  ThreadRenameResult,
} from './thread-management.js';

/**
 * 瀏覽器那一端。
 *
 * 這裡不需要 agent——驗的是 client 送出去的東西長什麼樣：路徑、media type、封包。
 * server 端那一半在 `@nexus/harness` 的 `wire.test.ts`，兩邊各驗各的，中間靠這份
 * 共用的協定接起來。
 */

/** 不在結果表上的成功回應：GET 的本體，或故意送壞的結果，`successResponse` 收不下。 */
function rawSuccess(id: number, result: unknown) {
  return { type: 'success', id, result };
}

interface Seen {
  readonly url: string;
  readonly contentType: string | null;
  readonly body: unknown;
}

/**
 * 假的 fetch。JSON 回應帶了 `id` 的，`id` 換成送出去的那一個：這裡驗的是結果的形狀，編號對不上另外測
 * （client 對不上的編號回 `invalid_response`）。
 */
function stub(respond: (seen: Seen) => Response) {
  const calls: Seen[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const seen: Seen = {
      url: String(input),
      contentType: new Headers(init?.headers).get('content-type'),
      body: JSON.parse(String(init?.body)),
    };
    calls.push(seen);
    const response = respond(seen);
    const sentId = (seen.body as { id?: unknown }).id;
    if (sentId === undefined || !response.headers.get('content-type')?.includes('json')) {
      return response;
    }
    const json: unknown = await response
      .clone()
      .json()
      .catch(() => undefined);
    if (
      typeof json !== 'object' ||
      json === null ||
      typeof (json as { id?: unknown }).id !== 'number'
    ) {
      return response;
    }
    return Response.json({ ...json, id: sentId }, { status: response.status });
  };
  return { calls, client: createWireClient({ baseUrl: 'http://agent.test/', fetch: fetchImpl }) };
}

function sseResponse(events: readonly Event[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(new TextEncoder().encode(encodeSseFrame(event)));
      }
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

const FRAME = {
  type: 'event',
  seq: 0,
  event_id: 't:0',
  method: 'lifecycle',
  params: { namespace: [], timestamp: 0, data: { event: 'running', graph_name: 'root' } },
} as Event;

describe('GET /threads 的釘選與封存集合（#633）', () => {
  const row = { threadId: 'a', updatedAt: 1, running: false, blank: false };
  const listWith = async (extra: Record<string, unknown>) => {
    // GET 沒有 body，`stub` 的 JSON.parse 吃不下，直接給 fetch 替身。
    const client = createWireClient({
      baseUrl: 'http://agent.test/',
      fetch: async () =>
        Response.json({ type: 'success', result: { items: [row], unreadable: 0, ...extra } }),
    });
    const outcome = await client.listThreads();
    if (outcome.kind !== 'ok') throw new Error('應該是 ok');
    return outcome.result;
  };

  it('兩格都是字串陣列就原樣帶出來，順序不動', async () => {
    const result = await listWith({ pinnedThreadIds: ['b', 'a'], archivedThreadIds: ['c'] });
    expect(result.pinnedThreadIds).toEqual(['b', 'a']);
    expect(result.archivedThreadIds).toEqual(['c']);
  });

  it('空陣列也帶：空集合不是缺席', async () => {
    const result = await listWith({ pinnedThreadIds: [], archivedThreadIds: [] });
    expect(result.pinnedThreadIds).toEqual([]);
    expect(result.archivedThreadIds).toEqual([]);
  });

  it('沒送、或不是字串陣列的那一格就省略（不帶 key），另一格不受影響', async () => {
    const absent = await listWith({});
    expect(absent).not.toHaveProperty('pinnedThreadIds');
    expect(absent).not.toHaveProperty('archivedThreadIds');
    for (const bad of [null, 'a', 3, { 0: 'a' }, ['a', 1], [null]]) {
      const result = await listWith({ pinnedThreadIds: bad, archivedThreadIds: ['c'] });
      expect(result).not.toHaveProperty('pinnedThreadIds');
      expect(result.archivedThreadIds).toEqual(['c']);
    }
  });
});

describe('GET /threads 每一列的分叉來源（#1580）', () => {
  const listRow = async (extra: Record<string, unknown>) => {
    const client = createWireClient({
      baseUrl: 'http://agent.test/',
      fetch: async () =>
        Response.json({
          type: 'success',
          result: {
            items: [{ threadId: 'a', updatedAt: 1, running: false, blank: false, ...extra }],
            unreadable: 0,
          },
        }),
    });
    return client.listThreads();
  };

  it('server 帶了 parentThreadId，列裡就有；沒帶就沒有這個鍵', async () => {
    const forked = await listRow({ parentThreadId: 'p' });
    if (forked.kind !== 'ok') throw new Error('應該是 ok');
    expect(forked.result.items[0]?.parentThreadId).toBe('p');
    const plain = await listRow({});
    if (plain.kind !== 'ok') throw new Error('應該是 ok');
    expect(plain.result.items[0]).not.toHaveProperty('parentThreadId');
  });

  it('parentThreadId 不是字串就是不認得的一列', async () => {
    await expect(listRow({ parentThreadId: 3 })).rejects.toThrow('不認得的一列');
  });
});

describe('上行回了非 2xx（#1355）', () => {
  const failWith = (status: number, body: string) =>
    stub(() => new Response(body, { status, headers: { 'content-type': 'text/html' } })).client;

  it('拋 UplinkTransportError，帶 status 與 body，message 維持舊格式', async () => {
    const error = await failWith(502, '<h1>Bad Gateway</h1>')
      .runStart('t 1', '哈囉')
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UplinkTransportError);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: 'UplinkTransportError',
      status: 502,
      body: '<h1>Bad Gateway</h1>',
      message: '上行被載體層擋下：502 <h1>Bad Gateway</h1>',
    });
  });

  it('各種狀態碼各帶各的 status；本文是空字串也照給', async () => {
    for (const status of [400, 401, 413, 500, 503, 504]) {
      const error = await failWith(status, '')
        .runCancel('t 1')
        .catch((caught: unknown) => caught);
      expect(error, String(status)).toBeInstanceOf(UplinkTransportError);
      expect((error as UplinkTransportError).status).toBe(status);
      expect((error as UplinkTransportError).body).toBe('');
    }
  });

  it('2xx 但命令被拒（`rejected`）不是這個錯誤：照舊走結果', async () => {
    const { client } = stub(() =>
      Response.json(errorResponse(1, 'invalid_argument', '不認得這個命令')),
    );
    await expect(client.runStart('t 1', '哈囉')).resolves.toMatchObject({ type: 'error' });
  });
});

describe('瀏覽器端的 client', () => {
  it('上行走路徑指名的 method，而且封包裡也帶同一個', async () => {
    const { calls, client } = stub(() =>
      Response.json(successResponse('run.start', 1, { ok: true, value: { run_id: 'r1' } })),
    );
    await client.runStart('t 1', '哈囉');
    await client.inputRespond('t 1', { namespace: [], interrupt_id: 'i1', response: { ok: true } });

    expect(calls[0]?.url).toBe('http://agent.test/threads/t%201/commands/run.start');
    expect(calls[0]?.contentType).toBe('application/json');
    expect(calls[0]?.body).toMatchObject({ id: 1, method: 'run.start' });
    expect(calls[1]?.url).toBe('http://agent.test/threads/t%201/commands/input.respond');
    // 封包 id 是遞增的，回應才對得回哪一個命令。
    expect(calls[1]?.body).toMatchObject({ id: 2, method: 'input.respond' });
  });

  it('宿主頁工具（#2374）：hostTools 送成 params.host_tools，沒給就不帶', async () => {
    const { calls, client } = stub(() =>
      Response.json(successResponse('run.start', 1, { ok: true, value: { run_id: 'r1' } })),
    );
    const hostTools = [
      { name: 'focus_device', description: '轉到設備', parameters: { type: 'object' as const } },
    ];
    await client.runStart('t 1', '轉', { hostTools });
    await client.runStart('t 1', '再轉');
    expect((calls[0]?.body as { params: unknown }).params).toMatchObject({ host_tools: hostTools });
    expect((calls[1]?.body as { params: object }).params).not.toHaveProperty('host_tools');
  });

  it('中止這一輪走同一條 RPC family：路徑與封包各講一次 run.cancel，不帶 params', async () => {
    const { calls, client } = stub(() =>
      Response.json(successResponse('run.cancel', 1, { ok: true, value: { accepted: true } })),
    );
    const result = await client.runCancel('t 1');
    expect(calls[0]?.url).toBe('http://agent.test/threads/t%201/commands/run.cancel');
    expect(calls[0]?.body).toEqual({ id: 1, method: 'run.cancel' });
    expect(result).toMatchObject({
      type: 'success',
      result: { ok: true, value: { accepted: true } },
    });
  });

  it('改刪送出佇列走同一條 RPC family：路徑與封包各講一次 queue.update，params 原樣帶上', async () => {
    const { calls, client } = stub(() =>
      Response.json(successResponse('queue.update', 1, { ok: true, value: { accepted: true } })),
    );
    const result = await client.queueUpdate('t 1', {
      item_id: 'r1',
      action: { kind: 'edit', text: '改過' },
    });
    await client.queueUpdate('t 1', { item_id: 'r2', action: { kind: 'remove' } });
    expect(calls[0]?.url).toBe('http://agent.test/threads/t%201/commands/queue.update');
    expect(calls[0]?.body).toEqual({
      id: 1,
      method: 'queue.update',
      params: { item_id: 'r1', action: { kind: 'edit', text: '改過' } },
    });
    expect(calls[1]?.body).toEqual({
      id: 2,
      method: 'queue.update',
      params: { item_id: 'r2', action: { kind: 'remove' } },
    });
    expect(result).toMatchObject({
      type: 'success',
      result: { ok: true, value: { accepted: true } },
    });
  });

  it('subagentSend 帶 clientTimeZone 才多一格 client_time_zone（#1734）', async () => {
    const { calls, client } = stub(() =>
      Response.json(successResponse('subagent.send', 1, { ok: true, value: { accepted: true } })),
    );
    await client.subagentSend('t', 'bg-1', '嗨', { clientTimeZone: 'Asia/Taipei' });
    await client.subagentSend('t', 'bg-1', '嗨', {});
    expect(calls[0]?.body).toMatchObject({
      params: { run_id: 'bg-1', text: '嗨', client_time_zone: 'Asia/Taipei' },
    });
    expect((calls[1]?.body as { params: object }).params).toEqual({ run_id: 'bg-1', text: '嗨' });
  });

  it('subagentSend 帶 messageId 才多一格 message_id（#4372）', async () => {
    const { calls, client } = stub(() =>
      Response.json(successResponse('subagent.send', 1, { ok: true, value: { accepted: true } })),
    );
    await client.subagentSend('t', 'bg-1', '嗨', { messageId: 'm1' });
    expect((calls[0]?.body as { params: object }).params).toEqual({
      run_id: 'bg-1',
      text: '嗨',
      message_id: 'm1',
    });
  });

  it('對單一背景子代理傳話與單獨停同一條 RPC family：路徑與封包各講一次 method，run_id 與 text 原樣帶上', async () => {
    const { calls, client } = stub(() =>
      Response.json(successResponse('subagent.send', 1, { ok: true, value: { accepted: true } })),
    );
    const sent = await client.subagentSend('t 1', 'bg-1', '  改看 b.ts\n');
    const stopped = await client.subagentInterrupt('t 1', 'bg-1');
    expect(calls[0]?.url).toBe('http://agent.test/threads/t%201/commands/subagent.send');
    expect(calls[0]?.body).toEqual({
      id: 1,
      method: 'subagent.send',
      params: { run_id: 'bg-1', text: '  改看 b.ts\n' },
    });
    expect(calls[1]?.url).toBe('http://agent.test/threads/t%201/commands/subagent.interrupt');
    expect(calls[1]?.body).toEqual({
      id: 2,
      method: 'subagent.interrupt',
      params: { run_id: 'bg-1' },
    });
    expect(sent).toMatchObject({
      type: 'success',
      result: { ok: true, value: { accepted: true } },
    });
    expect(stopped).toMatchObject({
      type: 'success',
      result: { ok: true, value: { accepted: true } },
    });
  });

  it('背景子代理的歷史走自己的路徑與同一套查詢；回來的一頁同 threadHistory，找不到是 rejected', async () => {
    const urls: string[] = [];
    const page = { events: [], firstSeq: 0, throughSeq: 0, hasMore: false, legacy: false };
    const client = createWireClient({
      baseUrl: 'http://agent.test/',
      fetch: async (input) => {
        urls.push(String(input));
        return String(input).includes('bg-gone')
          ? Response.json(errorResponse(null, 'subagent_not_found', '沒有這個子代理'))
          : Response.json({ type: 'success', result: page });
      },
    });
    const ok = await client.subagentHistory('t 1', 'bg-0123456789ab', { maxMessages: 5 });
    const missing = await client.subagentHistory('t 1', 'bg-gone');
    expect(urls[0]).toBe(
      'http://agent.test/threads/t%201/subagents/bg-0123456789ab/history?maxMessages=5',
    );
    expect(urls[1]).toBe('http://agent.test/threads/t%201/subagents/bg-gone/history');
    expect(ok).toEqual({ kind: 'ok', result: page });
    expect(missing).toEqual({
      kind: 'rejected',
      code: 'subagent_not_found',
      message: '沒有這個子代理',
    });
  });

  // 歷史裡的壞事件每次重連都抓到同一份：不驗的話它流進折疊器，那條 thread 永遠打不開（#1555）。
  it('歷史頁裡有形狀不對的事件：threadHistory 與 subagentHistory 都拋 WireProtocolError，field 指到哪一筆', async () => {
    const good = { type: 'event', method: 'lifecycle', params: { namespace: [], data: {} } };
    const page = (events: unknown[]) => ({
      events,
      firstSeq: 0,
      throughSeq: 0,
      hasMore: false,
      legacy: false,
    });
    const serve = (events: unknown[]) =>
      createWireClient({
        baseUrl: 'http://agent.test/',
        fetch: async () => Response.json({ type: 'success', result: page(events) }),
      });
    const missingMethod = { type: 'event', params: { namespace: [], data: {} } };
    const error = await serve([good, missingMethod])
      .threadHistory('t')
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect(error).toBeInstanceOf(WireProtocolError);
    expect((error as WireProtocolError).field).toBe('events[1].method');
    const sub = await serve([{ ...good, params: undefined }])
      .subagentHistory('t', 'bg-0123456789ab')
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect((sub as WireProtocolError).field).toBe('events[0].params');
    // 歷史不帶 seq；合格的整頁照常回來。
    expect(await serve([good, good]).threadHistory('t')).toMatchObject({ kind: 'ok' });
  });

  // 頁信封壞掉與事件壞掉是同一件事：歷史裡的壞資料每次重連都抓到同一份，呼叫端要能用同一個型別認出「重連沒有用」（#1555，PM 審查）。
  it.each([
    ['events', { events: 'nope', firstSeq: 0, throughSeq: 0, hasMore: false, legacy: false }],
    ['firstSeq', { events: [], firstSeq: '0', throughSeq: 0, hasMore: false, legacy: false }],
    ['throughSeq', { events: [], firstSeq: 0, hasMore: false, legacy: false }],
    ['hasMore', { events: [], firstSeq: 0, throughSeq: 0, hasMore: 'no', legacy: false }],
    ['legacy', { events: [], firstSeq: 0, throughSeq: 0, hasMore: false, legacy: null }],
    ['result', null],
    ['result', 'oops'],
  ])(
    '歷史頁的 %s 欄位不對：threadHistory 與 subagentHistory 都拋 WireProtocolError，field 指名那一格',
    async (field, result) => {
      const client = createWireClient({
        baseUrl: 'http://agent.test/',
        fetch: async () => Response.json({ type: 'success', result }),
      });
      for (const call of [
        () => client.threadHistory('t'),
        () => client.subagentHistory('t', 'bg-0123456789ab'),
      ]) {
        const error = await call().then(
          () => undefined,
          (reason: unknown) => reason,
        );
        expect(error).toBeInstanceOf(WireProtocolError);
        expect((error as WireProtocolError).field).toBe(field);
      }
    },
  );

  it('下行預設訂全部放行的 channel，回來的是解好的封包', async () => {
    const { calls, client } = stub(() => sseResponse([FRAME]));
    const events = await client.openEvents('t2');
    const collected: Event[] = [];
    for await (const event of events) {
      collected.push(event);
    }
    expect(calls[0]?.url).toBe('http://agent.test/threads/t2/stream');
    expect(calls[0]?.body).toEqual({ channels: [...WIRE_CHANNELS] });
    expect(collected).toEqual([FRAME]);
  });

  it('協定層的拒絕拿得到原因，不是一條空的串流', async () => {
    const { client } = stub(() =>
      Response.json(errorResponse(null, 'not_supported', '不支援 since')),
    );
    await expect(client.openEvents('t3')).rejects.toThrow('不支援 since');
  });

  it('協定層的拒絕丟 WireRejectedError，碼與原文各有欄位，message 逐字不變（#1481）', async () => {
    const packet = errorResponse(null, 'thread_at_capacity', '這台 server 的 thread 數已到上限');
    const { client } = stub(() => Response.json(packet));
    const error: unknown = await client.openEvents('t3').then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(WireRejectedError);
    expect(error).toBeInstanceOf(Error);
    const rejected = error as WireRejectedError;
    expect(rejected.name).toBe('WireRejectedError');
    expect(rejected.code).toBe('thread_at_capacity');
    expect(rejected.serverMessage).toBe('這台 server 的 thread 數已到上限');
    expect(rejected.message).toBe(`下行被拒：${JSON.stringify(packet)}`);
  });

  it('error 封包沒給 message：serverMessage 是固定說明；碼不是字串就不算 error 封包', async () => {
    const noMessage = stub(() => Response.json({ type: 'error', error: 'unknown_error' }));
    await expect(noMessage.client.openEvents('t3')).rejects.toMatchObject({
      code: 'unknown_error',
      serverMessage: '對方拒絕了，但沒有說明原因',
    });
    for (const body of [{ type: 'error', error: 7 }, { type: 'error' }, { type: 'success' }]) {
      const { client } = stub(() => Response.json(body));
      const error: unknown = await client.openEvents('t3').then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(WireRejectedError);
      expect((error as Error).message).toBe(`下行被拒：${JSON.stringify(body)}`);
    }
  });

  it('body 解析不出 error 封包（純文字、null、壞 JSON）：照舊丟一般的 Error，message 是原文', async () => {
    for (const text of ['sorry', 'null', '[1]', '{"type":"error"']) {
      const { client } = stub(
        () => new Response(text, { headers: { 'content-type': 'text/plain' } }),
      );
      const error: unknown = await client.openEvents('t3').then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(WireRejectedError);
      expect((error as Error).message).toBe(`下行被拒：${text}`);
    }
  });

  it('載體層的錯照 status 報出來', async () => {
    const { client } = stub(
      () => new Response('content type must be application/json', { status: 415 }),
    );
    await expect(client.openEvents('t4')).rejects.toThrow('415');
    const commands = stub(() => new Response('not found', { status: 404 }));
    await expect(commands.client.runStart('t4', '哈囉')).rejects.toThrow('404');
  });

  it('斜線命令走同一條 RPC family，路徑與封包各講一次 method', async () => {
    const { calls, client } = stub((seen) =>
      Response.json(
        String(seen.url).endsWith('slash.list')
          ? successResponse('slash.list', 1, {
              ok: true,
              value: { commands: [{ name: 'plan', description: '進出計劃模式' }] },
            })
          : successResponse('slash.run', 2, {
              ok: true,
              value: { kind: 'success', command_id: 'cmd-1', text: '開了。' },
            }),
      ),
    );

    expect(await client.slashList('t5')).toEqual({
      kind: 'ok',
      commands: [{ name: 'plan', description: '進出計劃模式' }],
    });
    expect(await client.slashRun('t5', '/plan')).toEqual({
      kind: 'success',
      command_id: 'cmd-1',
      text: '開了。',
    });

    expect(calls[0]?.url).toBe('http://agent.test/threads/t5/commands/slash.list');
    expect(calls[0]?.body).toEqual({ id: 1, method: 'slash.list' });
    expect(calls[1]?.url).toBe('http://agent.test/threads/t5/commands/slash.run');
    // **原文原樣送過去**：要不要 trim 是命令自己的文法決定的。
    expect(calls[1]?.body).toEqual({ id: 2, method: 'slash.run', params: { line: '/plan' } });
  });

  it('descriptor 的 runWhileBusy（#1516）：字串陣列照實讀回、凍過；不是字串陣列整份回應讀不懂', async () => {
    const listOf = (commands: unknown[]) =>
      stub(() => Response.json(rawSuccess(1, { ok: true, value: { commands } }))).client.slashList(
        't5',
      );
    const listed = await listOf([
      { name: 'goal', description: '目標', runWhileBusy: ['pause'] },
      { name: 'plan', description: '計劃' },
      { name: 'a', description: 'a', runWhileBusy: [] },
    ]);
    if (listed.kind !== 'ok') throw new Error('slash.list 應該成功');
    expect(listed.commands).toEqual([
      { name: 'goal', description: '目標', runWhileBusy: ['pause'] },
      { name: 'plan', description: '計劃' },
      { name: 'a', description: 'a', runWhileBusy: [] },
    ]);
    expect(Object.isFrozen(listed.commands[0]?.runWhileBusy)).toBe(true);
    for (const runWhileBusy of ['pause', ['pause', 1, null]]) {
      expect(
        await listOf([{ name: 'b', description: 'b', runWhileBusy }]),
        JSON.stringify(runWhileBusy),
      ).toMatchObject({ kind: 'rejected', code: 'invalid_response' });
    }
  });

  it('goal.pause（#1516）：走同一條 RPC family，業務失敗在成功回應裡原樣交出', async () => {
    const stale = {
      ok: false,
      error: { code: 'goal_stale', current: { id: 'g1', revision: 3, phase: 'active' } },
    } as const;
    const { calls, client } = stub(() => Response.json(successResponse('goal.pause', 1, stale)));
    const outcome = await client.goalPause('t6', { goalId: 'g1', revision: 2 });
    expect(outcome).toEqual({ kind: 'ok', result: stale });
    expect(calls[0]?.url).toBe('http://agent.test/threads/t6/commands/goal.pause');
    expect(calls[0]?.body).toEqual({
      id: 1,
      method: 'goal.pause',
      params: { goalId: 'g1', revision: 2 },
    });
  });

  it('斜線命令帶附件（#732）：descriptor 的 input.attachments 照實讀回；slashRun 的 attachments 非空才送', async () => {
    const { calls, client } = stub((seen) =>
      Response.json(
        String(seen.url).endsWith('slash.list')
          ? successResponse('slash.list', 1, {
              ok: true,
              value: {
                commands: [
                  {
                    name: 'goal',
                    description: '目標',
                    input: { hint: '[<目標>]', attachments: true },
                  },
                  {
                    name: 'plan',
                    description: '計劃',
                    input: { hint: '[off]', attachments: false },
                  },
                ],
              },
            })
          : successResponse('slash.run', 2, {
              ok: true,
              value: { kind: 'success', command_id: 'cmd-1' },
            }),
      ),
    );
    const listed = await client.slashList('t5');
    expect(listed).toEqual({
      kind: 'ok',
      commands: [
        { name: 'goal', description: '目標', input: { hint: '[<目標>]', attachments: true } },
        { name: 'plan', description: '計劃', input: { hint: '[off]', attachments: false } },
      ],
    });
    const file = { type: 'file', receiptId: 'r1' } as const;
    await client.slashRun('t5', '/goal 目標', [file]);
    await client.slashRun('t5', '/goal 目標', []);
    expect(calls[1]?.body).toEqual({
      id: 2,
      method: 'slash.run',
      params: { line: '/goal 目標', attachments: [file] },
    });
    expect(calls[2]?.body).toEqual({ id: 3, method: 'slash.run', params: { line: '/goal 目標' } });
  });

  it('這條線拒絕發派與命令自己失敗，回來的是兩種形狀', async () => {
    const refused = stub(() =>
      Response.json(errorResponse(1, 'invalid_argument', '這條 thread 正在跑')),
    );
    expect(await refused.client.slashRun('t6', '/plan')).toEqual({
      kind: 'rejected',
      code: 'invalid_argument',
      message: '這條 thread 正在跑',
    });

    // 命令自己失敗是**成功的發派**，所以它走 200 ＋ success 封包。
    const failed = stub(() =>
      Response.json(
        successResponse('slash.run', 1, {
          ok: true,
          value: { kind: 'error', command_id: 'cmd-2', text: '參數不對。' },
        }),
      ),
    );
    expect(await failed.client.slashRun('t6', '/plan of')).toEqual({
      kind: 'error',
      command_id: 'cmd-2',
      text: '參數不對。',
    });

    // 拋錯路徑上沒有 command_id（執行器往外拋的是 handler 原本那顆錯誤）——**那不是
    // 壞掉的結果**，所以 client 收得下。
    const thrown = stub(() =>
      Response.json(
        successResponse('slash.run', 1, { ok: true, value: { kind: 'error', text: '炸了。' } }),
      ),
    );
    expect(await thrown.client.slashRun('t6', '/boom')).toEqual({ kind: 'error', text: '炸了。' });
  });

  it('認不得的一行不是錯誤，是三值裡的 unknown', async () => {
    const { client } = stub(() =>
      Response.json(successResponse('slash.run', 1, { ok: true, value: { kind: 'unknown' } })),
    );
    expect(await client.slashRun('t7', '/nope')).toEqual({ kind: 'unknown' });
  });

  it('線上回了認不得的形狀就回 invalid_response，不是靜靜當成別的東西（#3324）', async () => {
    const unreadable = { kind: 'rejected', code: 'invalid_response' };
    const badKind = stub(() => Response.json(rawSuccess(1, { ok: true, value: { kind: 'ok' } })));
    expect(await badKind.client.slashRun('t8', '/plan')).toMatchObject(unreadable);
    const noList = stub(() => Response.json(rawSuccess(1, { ok: true, value: {} })));
    expect(await noList.client.slashList('t8')).toMatchObject(unreadable);
    const badDescriptor = stub(() =>
      Response.json(rawSuccess(1, { ok: true, value: { commands: [{}] } })),
    );
    expect(await badDescriptor.client.slashList('t8')).toMatchObject(unreadable);
    const unwrapped = stub(() => Response.json(rawSuccess(1, { kind: 'unknown' })));
    expect(await unwrapped.client.slashRun('t8', '/plan')).toMatchObject(unreadable);
  });

  it('回應不是 JSON：invalid_response，訊息帶 JSON 解析器的原因', async () => {
    const { client } = stub(() => new Response('nope', { status: 200 }));
    let reason = '';
    try {
      JSON.parse('nope');
    } catch (error) {
      reason = (error as Error).message;
    }
    expect(await client.slashRun('t8', '/plan')).toEqual({
      kind: 'rejected',
      code: 'invalid_response',
      message: `slash.run 的回應不是 JSON：${reason}`,
    });
  });

  it('技能清單（#1574 N0929）：路徑與封包講 skill.list；多的格子（正文）剝掉、凍過', async () => {
    const { calls, client } = stub(() =>
      Response.json(
        rawSuccess(1, {
          ok: true,
          value: {
            skills: [
              {
                name: 'deploy',
                description: '部署',
                path: '/skills/deploy/SKILL.md',
                modelInvocable: false,
                content: '正文',
              },
              {
                name: 'normal',
                description: '一般',
                whenToUse: '平常',
                modelInvocable: true,
                body: '正文',
              },
            ],
          },
        }),
      ),
    );
    const listed = await client.skillList('t9');
    expect(calls[0]?.url).toBe('http://agent.test/threads/t9/commands/skill.list');
    expect(calls[0]?.body).toEqual({ id: 1, method: 'skill.list' });
    if (listed.kind !== 'ok') throw new Error('skill.list 應該成功');
    // `toStrictEqual` 連「多一格」都分得出：伺服器多送的 `content`／`body` 不在 client 交出的物件上。
    expect(listed.skills).toStrictEqual([
      {
        name: 'deploy',
        description: '部署',
        path: '/skills/deploy/SKILL.md',
        modelInvocable: false,
      },
      { name: 'normal', description: '一般', whenToUse: '平常', modelInvocable: true },
    ]);
    expect(Object.isFrozen(listed.skills[0])).toBe(true);
  });

  it.each([
    ['沒有 skills 陣列', {}],
    ['少 modelInvocable', { skills: [{ name: 'a', description: 'a' }] }],
    [
      'modelInvocable 不是布林',
      { skills: [{ name: 'a', description: 'a', modelInvocable: 'yes' }] },
    ],
    ['少 description', { skills: [{ name: 'a', modelInvocable: true }] }],
    [
      'whenToUse 不是字串',
      { skills: [{ name: 'a', description: 'a', modelInvocable: true, whenToUse: 1 }] },
    ],
    [
      'path 不是字串',
      { skills: [{ name: 'a', description: 'a', modelInvocable: true, path: null }] },
    ],
    ['一列是 null', { skills: [null] }],
  ] as const)(
    'skill.list 的格子不對（%s）就回 invalid_response，不默默收下',
    async (_name, value) => {
      const { client } = stub(() => Response.json(rawSuccess(1, { ok: true, value })));
      expect(await client.skillList('t9')).toMatchObject({
        kind: 'rejected',
        code: 'invalid_response',
      });
    },
  );
});

function recording(result: Record<string, unknown>) {
  const seen: { url: string; method?: string; type: string | null; signal?: AbortSignal }[] = [];
  const client = createWireClient({
    baseUrl: 'http://agent.test/',
    fetch: async (input, init) => {
      seen.push({
        url: String(input),
        method: init?.method,
        type: new Headers(init?.headers).get('content-type'),
        signal: init?.signal ?? undefined,
      });
      return Response.json(rawSuccess(0, result));
    },
  });
  return { seen, client };
}

it.each([
  ['fileReferences', '建不起來'],
  ['sessionReferences', '讀不了'],
] as const)('%s：「不提供」與協定層的拒絕是兩種形狀', async (method, message) => {
  const reply = (body: unknown) =>
    createWireClient({ baseUrl: 'http://agent.test', fetch: async () => Response.json(body) });
  expect(await reply(rawSuccess(0, { available: false }))[method]('t', '')).toEqual({
    kind: 'ok',
    result: { available: false },
  });
  expect(await reply(errorResponse(null, 'unknown_error', message))[method]('t', '')).toEqual({
    kind: 'rejected',
    code: 'unknown_error',
    message,
  });
});

describe('列檔（#651）', () => {
  it('GET 路徑掛在 thread 底下，query 原文帶上，帶 JSON header 與呼叫者的 signal', async () => {
    const { seen, client } = recording({
      available: true,
      candidates: [{ path: '/a b/c.ts', kind: 'file' }],
    });
    const controller = new AbortController();
    const outcome = await client.fileReferences('t 1', '/a b/c', controller.signal);
    expect(seen).toEqual([
      {
        url: 'http://agent.test/threads/t%201/file-references?query=%2Fa+b%2Fc',
        method: 'GET',
        type: 'application/json',
        signal: controller.signal,
      },
    ]);
    expect(outcome).toEqual({
      kind: 'ok',
      result: { available: true, candidates: [{ path: '/a b/c.ts', kind: 'file' }] },
    });
  });
});

describe('列會話候選（#713）', () => {
  const candidate = {
    sessionId: 's/1',
    label: '標題',
    cwd: '/專案',
    sameWorkspace: true,
    createdAt: 1,
    updatedAt: 2,
    parentSessionId: 'p',
    parentLabel: '父',
    mention: '@[標題](nexus-session:x)',
  };

  it('GET 路徑掛在 thread 底下，query 原文帶上，帶 JSON header 與呼叫者的 signal', async () => {
    const { seen, client } = recording({
      available: true,
      candidates: [
        candidate,
        {
          ...candidate,
          sessionId: 'n',
          cwd: undefined,
          parentSessionId: undefined,
          parentLabel: undefined,
        },
      ],
    });
    const controller = new AbortController();
    const outcome = await client.sessionReferences('t 1', '標 題', controller.signal);
    expect(seen).toEqual([
      {
        url: 'http://agent.test/threads/t%201/session-references?query=%E6%A8%99+%E9%A1%8C',
        method: 'GET',
        type: 'application/json',
        signal: controller.signal,
      },
    ]);
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok' || !outcome.result.available) throw new Error('不該走到這裡');
    expect(outcome.result.candidates[0]).toEqual(candidate);
    // 選填的欄位沒有就是沒有這個鍵，不是 undefined。
    expect(Object.keys(outcome.result.candidates[1] ?? {})).not.toContain('cwd');
    expect(Object.keys(outcome.result.candidates[1] ?? {})).not.toContain('parentSessionId');
  });

  it.each([
    { ...candidate, sessionId: 1 },
    { ...candidate, sameWorkspace: 'yes' },
    { ...candidate, cwd: 3 },
    { ...candidate, mention: undefined },
    null,
  ])('形狀不對的候選整個拒絕：%j', async (bad) => {
    const client = createWireClient({
      baseUrl: 'http://agent.test',
      fetch: async () => Response.json(rawSuccess(0, { available: true, candidates: [bad] })),
    });
    await expect(client.sessionReferences('t', '')).rejects.toThrow('不認得的候選');
  });
});

describe('被拒時把 server 的錯誤碼交給呼叫端（#764）', () => {
  // 每個會回 `rejected` 的方法一列：server 回什麼碼，呼叫端就拿到什麼碼，原樣、不改寫。
  // 回的碼刻意用每個方法不會自己合成的那一個，這樣「碼從哪來」只有一個答案。
  const rejectedCalls: readonly (readonly [
    string,
    (client: ReturnType<typeof createWireClient>) => Promise<unknown>,
  ])[] = [
    ['slashList', (c) => c.slashList('t')],
    ['skillList', (c) => c.skillList('t')],
    ['slashRun', (c) => c.slashRun('t', '/plan')],
    ['goalPause', (c) => c.goalPause('t', { goalId: 'g', revision: 1 })],
    ['feedbackPut', (c) => c.feedbackPut('t', {} as never)],
    ['feedbackDelete', (c) => c.feedbackDelete('t', {} as never)],
    ['feedbackList', (c) => c.feedbackList('t')],
    ['feedbackRecord', (c) => c.feedbackRecord('t', {} as never)],
    ['listThreads', (c) => c.listThreads()],
    ['searchThreads', (c) => c.searchThreads('q')],
    ['threadHistory', (c) => c.threadHistory('t')],
    ['subagentHistory', (c) => c.subagentHistory('t', 'bg-0123456789ab')],
    ['trajectoryTurn', (c) => c.trajectoryTurn('t', {} as never)],
    ['fileReferences', (c) => c.fileReferences('t', '')],
    ['sessionReferences', (c) => c.sessionReferences('t', '')],
  ];

  it.each(rejectedCalls)('%s 被拒時帶 server 的碼與原因', async (_name, call) => {
    const client = createWireClient({
      baseUrl: 'http://agent.test',
      fetch: async () => Response.json(errorResponse(1, 'not_supported', '這個部署沒開')),
    });
    expect(await call(client)).toEqual({
      kind: 'rejected',
      code: 'not_supported',
      message: '這個部署沒開',
    });
  });

  it('server 的錯誤缺 `error` 欄位：GET 沒有碼、不拿字串頂；上行是讀不懂的回應（#3324）', async () => {
    const client = createWireClient({
      baseUrl: 'http://agent.test',
      fetch: async () => Response.json({ type: 'error', id: 1, message: '沒說碼' }),
    });
    const listed = await client.listThreads();
    expect(listed).toEqual({ kind: 'rejected', message: '沒說碼' });
    expect(listed).not.toHaveProperty('code');
    expect(await client.slashList('t')).toMatchObject({
      kind: 'rejected',
      code: 'invalid_response',
    });
  });

  it('回應看不懂是 client 合成的 invalid_response，不是 server 的碼（#3324）', async () => {
    const client = createWireClient({
      baseUrl: 'http://agent.test',
      fetch: async () => Response.json(rawSuccess(1, { nope: true })),
    });
    expect(await client.feedbackList('t')).toMatchObject({
      kind: 'rejected',
      code: 'invalid_response',
    });
  });
});

/**
 * 型別層的釘子（[#1166](https://github.com/DemianLi/nexus-agent/issues/1166)）：`WireErrorResponse` 曾經對帶索引簽名的交集做
 * `Omit`，具名鍵全掉了，`UplinkResult` 在 `type === 'error'` 之後不收窄、`message` 讀出 `any`。
 * 這一組由 `pnpm -r run typecheck` 檢；跑起來只是無害的空操作。
 */
describe('WireErrorResponse 的型別', () => {
  it('具名鍵還在：message 是 string、error 是 WireErrorCode、type 是字面量 error', () => {
    expectTypeOf<WireErrorResponse['message']>().toEqualTypeOf<string>();
    expectTypeOf<WireErrorResponse['error']>().toEqualTypeOf<WireErrorCode>();
    expectTypeOf<WireErrorResponse['type']>().toEqualTypeOf<'error'>();
  });

  it('UplinkResult 在 type === error 之後收窄，message 是 string 不是 any', () => {
    const narrow = (result: UplinkResult) => {
      if (result.type === 'error') {
        expectTypeOf(result.message).toEqualTypeOf<string>();
      }
    };
    expect(typeof narrow).toBe('function');
    expect(errorResponse(1, 'invalid_argument', '壞了').message).toBe('壞了');
  });
});

/**
 * 型別層的釘子（#1580 審查 N1）：client 把結果原樣轉交、web 收的錯誤碼是 `string`，所以碼拼錯或成功值的鍵改名，
 * 執行期測試與下游 tsc 都還是綠的。這一組由 `pnpm -r run typecheck` 檢；跑起來只是無害的空操作。
 */
describe('thread.rename／thread.fork 結果的型別', () => {
  it('分叉：錯誤碼恰好兩個，成功值只有 threadId', () => {
    expectTypeOf<ThreadForkError['code']>().toEqualTypeOf<
      'thread_not_found' | 'fork_unavailable'
    >();
    expectTypeOf<Extract<ThreadForkResult, { ok: true }>['value']>().toEqualTypeOf<{
      readonly threadId: string;
    }>();
  });

  it('改名：錯誤碼恰好兩個，成功值是 title 與 seq', () => {
    expectTypeOf<ThreadRenameError['code']>().toEqualTypeOf<'thread_not_found' | 'title_invalid'>();
    expectTypeOf<Extract<ThreadRenameResult, { ok: true }>['value']>().toEqualTypeOf<{
      readonly title: string;
      readonly seq: number;
    }>();
  });
});

describe('原始事件與會話日誌下載（#3946）', () => {
  it('事件：GET 帶 from、limit，帶 JSON header 與 signal，結果原樣', async () => {
    const page = { events: [{ type: 'turn/start', seq: 4, time: 1, data: { a: 1 } }], next: null };
    const { seen, client } = recording(page);
    const controller = new AbortController();
    const outcome = await client.threadEvents('t 1', { from: 4, limit: 20 }, controller.signal);
    expect(seen).toEqual([
      {
        url: 'http://agent.test/threads/t%201/events?from=4&limit=20',
        method: 'GET',
        type: 'application/json',
        signal: controller.signal,
      },
    ]);
    expect(outcome).toEqual({ kind: 'ok', result: page });
  });

  it('事件、能不能下載、下載：沒給 limit 就不帶，沒給 signal 就不帶；給了就照轉', async () => {
    const inits: { url: string; init: RequestInit | undefined }[] = [];
    const client = createWireClient({
      baseUrl: 'http://agent.test',
      fetch: async (input, init) => {
        inits.push({ url: String(input), init });
        return new Response(
          JSON.stringify({ type: 'success', result: { events: [], next: null } }),
          {
            headers: { 'content-disposition': 'attachment; filename="t.session.v1.jsonl"' },
          },
        );
      },
    });
    await client.threadEvents('t', { from: 0 });
    await client.threadLogAccess('t');
    await client.downloadThreadLog('t');
    expect(inits[0]?.url).toBe('http://agent.test/threads/t/events?from=0');
    for (const { init } of inits) expect(init !== undefined && 'signal' in init).toBe(false);

    inits.length = 0;
    const controller = new AbortController();
    await client.threadLogAccess('t', controller.signal);
    await client.downloadThreadLog('t', controller.signal);
    for (const { init } of inits) expect(init?.signal).toBe(controller.signal);
  });

  it('事件：拒絕照協定層的錯誤碼回', async () => {
    const client = createWireClient({
      baseUrl: 'http://agent.test',
      fetch: async () => Response.json(errorResponse(null, 'unknown_error', '沒有這條')),
    });
    expect(await client.threadEvents('t', { from: 0 })).toEqual({
      kind: 'rejected',
      code: 'unknown_error',
      message: '沒有這條',
    });
  });

  it('能不能下載：HEAD，帶 JSON header，照狀態碼回', async () => {
    const seen: { url: string; method?: string; type: string | null }[] = [];
    const answer = (status: number) =>
      createWireClient({
        baseUrl: 'http://agent.test',
        fetch: async (input, init) => {
          seen.push({
            url: String(input),
            method: init?.method,
            type: new Headers(init?.headers).get('content-type'),
          });
          return new Response(null, { status });
        },
      });
    expect(await answer(200).threadLogAccess('t/1')).toBe(true);
    expect(await answer(403).threadLogAccess('t/1')).toBe(false);
    expect(seen[0]).toEqual({
      url: 'http://agent.test/threads/t%2F1/log',
      method: 'HEAD',
      type: 'application/json',
    });
  });

  it('下載：位元組原樣，檔名取自 content-disposition', async () => {
    const bytes = new TextEncoder().encode('{"a":1}\n{"b":"中"}\n');
    const client = createWireClient({
      baseUrl: 'http://agent.test',
      fetch: async () =>
        new Response(bytes, {
          headers: {
            'content-type': 'application/x-ndjson',
            'content-disposition': 'attachment; filename="t-1.session.v3.jsonl"',
          },
        }),
    });
    const download = await client.downloadThreadLog('t-1');
    expect(download.fileName).toBe('t-1.session.v3.jsonl');
    expect(download.bytes).toEqual(bytes);
  });

  it('下載：被拒或沒有檔名就拋', async () => {
    const reply = (response: Response) =>
      createWireClient({ baseUrl: 'http://agent.test', fetch: async () => response });
    await expect(reply(new Response('no', { status: 403 })).downloadThreadLog('t')).rejects.toThrow(
      /403/u,
    );
    await expect(reply(new Response('x')).downloadThreadLog('t')).rejects.toThrow(/檔名/u);
  });
});
