/**
 * 對話行程死掉時，前台對轉送中的下行做什麼。對話行程換成 Unix socket 上的假 HTTP 伺服器、監督行程的 `down` 由測試決定什麼時候餵，
 * 所以「上游先斷、`down` 後到」這類順序是定死的，不靠運氣。`createFrontWireHandler`、轉送器、下行登記與控制面解碼都是真的。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { decodeSseStream, THREAD_DEATH_CAUSES, WIRE_MUX_PATH, type Event } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import type { StreamRecord } from './embed/audit.js';
import { FrontDownlinks, frameCutter, threadDeathCause } from './front-downlinks.js';
import { FrontForwarder } from './front-forward.js';
import { createFrontWireHandler } from './front-wire.js';
import { SupervisorClient } from './supervisor-client.js';
import {
  decodeFrontRequest,
  encodeFrontEvent,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
  type DeathCause,
} from './supervisor-protocol.js';
import { MAX_MISSED_HEARTBEATS, startWireServer } from './wire-server.js';
import type { IdleSweepingWireHandler } from './wire-handler.js';
import { OWNER_PRINCIPAL, type WirePrincipal } from './wire-principal.js';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const FIRST = `event: lifecycle\ndata: ${JSON.stringify({
  type: 'event',
  method: 'lifecycle',
  seq: 1,
  params: { namespace: [], timestamp: 1, data: { event: 'running', graph_name: 'root' } },
})}\n\n`;

/** 假的對話行程：每條下行開線就寫 `: connected`，之後要寫什麼、怎麼收由測試拿 `responses` 決定。 */
async function conversation(
  respond = (response: ServerResponse) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(': connected\n\n');
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'fd-'));
  const socket = join(dir, 'c.sock');
  const responses: ServerResponse[] = [];
  const closed: ServerResponse[] = [];
  const server = createServer((_request, response) => {
    responses.push(response);
    response.once('close', () => closed.push(response));
    respond(response);
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { socket, responses, closed };
}

/** 前台那一套，接法同 `front-process.ts`。`socketFor` 決定每條 thread 在哪個 socket 上，回 `DeathCause` 就是沒起來。 */
function front(
  socketFor: (threadId: string) => string | { readonly down: DeathCause },
  options: { waitMs?: number; principal?: WirePrincipal; records?: StreamRecord[] } = {},
) {
  const input = new PassThrough();
  const output = new PassThrough();
  const forwarder = new FrontForwarder();
  const downlinks: FrontDownlinks = new FrontDownlinks({
    socketOf: (threadId) => supervisor.socketOf(threadId),
    waitMs: options.waitMs ?? 60_000,
  });
  const supervisor: SupervisorClient = new SupervisorClient({
    input,
    output,
    onDown: (_threadId, cause, socket) => {
      if (socket === undefined) return;
      downlinks.down(socket, cause);
      forwarder.forget(socket);
    },
  });
  let pending = Buffer.alloc(0);
  output.on('data', (chunk: Buffer) => {
    const taken = takeFrames(Buffer.concat([pending, chunk]));
    pending = Buffer.from(taken.rest);
    for (const payload of taken.frames) {
      const request = decodeFrontRequest(payload);
      if (request.type !== 'ensure') continue;
      const { threadId } = request;
      const at = socketFor(threadId);
      input.write(
        frame(
          encodeFrontEvent(
            typeof at === 'string'
              ? { type: 'up', threadId, socket: at }
              : { type: 'down', threadId, cause: at.down },
          ),
        ),
      );
    }
  });
  input.write(
    frame(
      encodeFrontEvent({
        type: 'hello',
        version: PROTOCOL_VERSION,
        token: '00112233445566778899aabbccddeeff',
      }),
    ),
  );
  const records = options.records;
  const principal = options.principal ?? OWNER_PRINCIPAL;
  const handler = createFrontWireHandler({
    local: {
      admit: () => undefined,
      embedRefusal: async () => undefined,
      accountRefusal: async () => undefined,
      handle: async () => new Response('local', { status: 418 }),
      close: async () => {},
      stopAdmission: () => {},
    } as unknown as IdleSweepingWireHandler,
    supervisor,
    forwarder,
    downlinks,
    auth: { authenticate: () => principal },
    ...(records !== undefined && {
      embedStreams: {
        recheck: () => ({ ok: true as const, principal: principal as never }),
        intervalMs: 60_000,
        audit: () => ({
          recordStream: async (record: StreamRecord) => {
            records.push(record);
          },
          recordAccess: async () => {},
        }),
      },
    }),
  });
  cleanups.push(async () => {
    input.end();
    await handler.close();
    forwarder.close();
  });
  return {
    handler,
    downlinks,
    down: (threadId: string, cause: DeathCause) => {
      input.write(frame(encodeFrontEvent({ type: 'down', threadId, cause })));
    },
  };
}

async function open(
  handler: IdleSweepingWireHandler,
  threadId = 't1',
  init: { signal?: AbortSignal; embed?: boolean } = {},
): Promise<Response> {
  return handler.handle(
    new Request(
      `http://nexus.test/${init.embed === true ? 'embed/' : ''}threads/${threadId}/stream`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        ...(init.signal !== undefined && { signal: init.signal }),
      },
    ),
  );
}

/** 背景讀整條下行；`events` 邊收邊長，`done` 在線收掉時兌現（出錯也算收掉）。 */
function follow(response: Response) {
  const events: Event[] = [];
  let ended = false;
  let failure: unknown;
  const done = (async () => {
    try {
      for await (const event of decodeSseStream(response.body!)) events.push(event);
    } catch (error) {
      failure = error;
    }
    ended = true;
  })();
  return { events, done, ended: () => ended, failure: () => failure };
}

const methods = (events: readonly Event[]): string[] => events.map((event) => event.method);
const pause = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));

describe('對話行程死掉時的下行', () => {
  it.each([
    ['被當場斷線', (response: ServerResponse) => response.destroy()],
    ['乾淨結束', (response: ServerResponse) => response.end()],
  ])('上游先%s、`down` 後到：線扣著不收，先交出 process/down 才結束', async (_name, die) => {
    const upstream = await conversation();
    const { handler, down } = front(() => upstream.socket);
    const line = follow(await open(handler));
    upstream.responses[0]!.write(FIRST);
    await expect.poll(() => line.events.length).toBe(1);

    die(upstream.responses[0]!);
    await pause();
    expect(line.ended()).toBe(false);

    down('t1', 'memory');
    await line.done;
    expect(line.failure()).toBeUndefined();
    expect(methods(line.events)).toEqual(['lifecycle', 'process/down']);
    expect(line.events[1]).toEqual({
      type: 'event',
      method: 'process/down',
      params: { namespace: [], data: { cause: 'memory' } },
    });
  });

  it.each(THREAD_DEATH_CAUSES)(
    '`down`（%s）先到、上游還開著：交出框、收線、斷掉上游',
    async (cause) => {
      const upstream = await conversation();
      const { handler, down } = front(() => upstream.socket);
      const line = follow(await open(handler));
      await expect.poll(() => upstream.responses.length).toBe(1);

      down('t1', cause);
      await line.done;
      expect(line.failure()).toBeUndefined();
      expect(line.events).toMatchObject([{ method: 'process/down', params: { data: { cause } } }]);
      await expect.poll(() => upstream.closed.length).toBe(1);
    },
  );

  it.each(['evicted', 'shutdown'] as const)('`down`（%s）：不送框，線照樣收掉', async (cause) => {
    const upstream = await conversation();
    const { handler, down } = front(() => upstream.socket);
    const response = await open(handler);
    await expect.poll(() => upstream.responses.length).toBe(1);
    const read = response.text();
    upstream.responses[0]!.end();
    await pause();

    down('t1', cause);
    // 比原始位元組：認不得死因的框解碼端會丟掉，看事件看不出來。
    expect(await read).toBe(': connected\n\n');
  });

  it('一直沒有 `down`（行程還活著、自己斷了下行）：等到上限就收線，不送框', async () => {
    const upstream = await conversation();
    const { handler } = front(() => upstream.socket, { waitMs: 300 });
    const line = follow(await open(handler));
    await expect.poll(() => upstream.responses.length).toBe(1);

    const cutAt = Date.now();
    upstream.responses[0]!.end();
    await line.done;
    expect(Date.now() - cutAt).toBeGreaterThanOrEqual(250);
    expect(line.failure()).toBeUndefined();
    expect(line.events).toEqual([]);
  });

  it('死在一顆框寫到一半（分隔的兩個換行也拆在兩塊）：殘段丟掉，最後一顆是 process/down', async () => {
    const upstream = await conversation();
    const { handler, down } = front(() => upstream.socket);
    const line = follow(await open(handler));
    await expect.poll(() => upstream.responses.length).toBe(1);
    const response = upstream.responses[0]!;

    response.write(FIRST.slice(0, 40));
    await pause(30);
    response.write(FIRST.slice(40, -1));
    await pause(30);
    response.write('\n');
    await expect.poll(() => line.events.length).toBe(1);
    response.write(FIRST.slice(0, 50));
    await pause(30);
    response.destroy();
    await pause(30);

    down('t1', 'crash');
    await line.done;
    expect(line.failure()).toBeUndefined();
    expect(methods(line.events)).toEqual(['lifecycle', 'process/down']);
  });

  it('同一條 thread 的兩條下行都收到；別條 thread 的不受影響', async () => {
    const first = await conversation();
    const other = await conversation();
    const { handler, down } = front((threadId) =>
      threadId === 't1' ? first.socket : other.socket,
    );
    const a = follow(await open(handler, 't1'));
    const b = follow(await open(handler, 't1'));
    const c = follow(await open(handler, 't2'));
    await expect.poll(() => first.responses.length + other.responses.length).toBe(3);

    down('t1', 'heap');
    await Promise.all([a.done, b.done]);
    expect(methods(a.events)).toEqual(['process/down']);
    expect(methods(b.events)).toEqual(['process/down']);
    expect(c.ended()).toBe(false);
    other.responses[0]!.write(FIRST);
    await expect.poll(() => methods(c.events)).toEqual(['lifecycle']);
  });

  it('嵌入版的下行一樣收到框，稽核只記一次 closed（server）', async () => {
    const upstream = await conversation();
    const records: StreamRecord[] = [];
    const { handler, down } = front(() => upstream.socket, {
      records,
      principal: {
        kind: 'embed',
        embedder: 'crm',
        subject: 'alice',
        userId: 'u-alice',
        sessionIdSha256: 'a'.repeat(64),
      },
    });
    const line = follow(await open(handler, 't1', { embed: true }));
    await expect.poll(() => upstream.responses.length).toBe(1);
    upstream.responses[0]!.destroy();
    await pause(30);

    down('t1', 'stalled');
    await line.done;
    await pause(30);
    expect(methods(line.events)).toEqual(['process/down']);
    expect(records.map(({ outcome }) => outcome)).toEqual(['opened', 'closed']);
    expect(records[1]).toMatchObject({ by: 'server' });
  });

  it.each(['客戶端斷線', '前台停機'])('扣著的時候%s：馬上放掉，不等上限', async (how) => {
    const upstream = await conversation();
    const { handler } = front(() => upstream.socket);
    const gone = new AbortController();
    const line = follow(await open(handler, 't1', { signal: gone.signal }));
    await expect.poll(() => upstream.responses.length).toBe(1);
    upstream.responses[0]!.end();
    await pause();
    expect(line.ended()).toBe(false);

    if (how === '客戶端斷線') gone.abort();
    else await handler.close();
    await line.done;
    expect(line.events).toEqual([]);
  });

  it('客戶端斷線時上游還開著：扣不住，馬上收掉', async () => {
    const upstream = await conversation();
    const { handler } = front(() => upstream.socket);
    const gone = new AbortController();
    const line = follow(await open(handler, 't1', { signal: gone.signal }));
    await expect.poll(() => upstream.responses.length).toBe(1);
    gone.abort();
    await line.done;
    expect(line.events).toEqual([]);
  });

  it('前台停機之後上游才結束：不扣', async () => {
    const upstream = await conversation();
    const { handler } = front(() => upstream.socket);
    const line = follow(await open(handler));
    await expect.poll(() => upstream.responses.length).toBe(1);
    await handler.close();
    upstream.responses[0]!.end();
    await line.done;
    expect(line.events).toEqual([]);
  });

  it('等不到 `down` 的乾淨結束：沒寫完的尾巴照樣交出去', async () => {
    const upstream = await conversation();
    const { handler } = front(() => upstream.socket, { waitMs: 100 });
    const response = await open(handler);
    await expect.poll(() => upstream.responses.length).toBe(1);
    upstream.responses[0]!.end(FIRST.slice(0, 40));
    expect(await response.text()).toBe(`: connected\n\n${FIRST.slice(0, 40)}`);
  });

  /**
   * 開一條真的 HTTP 下行、拿到回應就不讀，對話行程灌到寫不出去。回來的時候前台往客戶端那條回應一定塞著：
   * 沒塞住就送 `down`，剩下的量 kernel 吃得下，線會正常收完，心跳沒東西可淘汰。
   */
  async function stuckClient(heartbeatIntervalMs: number) {
    const upstream = await conversation();
    const { handler, down } = front(() => upstream.socket);
    const disconnects: string[] = [];
    const server = await startWireServer({
      handler,
      port: 0,
      heartbeatIntervalMs,
      warnDisconnect: (message) => disconnects.push(message),
    });
    const writes = vi.spyOn(ServerResponse.prototype, 'write');
    const client = httpRequest(`${server.url}/threads/t1/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    cleanups.push(async () => {
      writes.mockRestore();
      client.destroy();
      await server.close();
    });
    client.on('error', () => undefined);
    client.on('response', (response) => {
      response.on('error', () => undefined);
      response.pause();
    });
    client.end('{}');
    await expect.poll(() => upstream.responses.length).toBe(1);
    const source = upstream.responses[0]!;
    const big = `event: x\ndata: "${'x'.repeat(64 * 1024)}"\n\n`;
    for (let sent = 0; sent < 256; sent += 1) source.write(big);
    // 連續三次看到同一個位元組數、而且在等 `'drain'`，才算塞住。
    const seen: number[] = [];
    await expect
      .poll(
        () => {
          const outgoing = (writes.mock.contexts as ServerResponse[]).find((one) => one !== source);
          seen.push(outgoing?.writableNeedDrain === true ? outgoing.writableLength : -seen.length);
          const [first, ...rest] = seen.slice(-3);
          return rest.length === 2 && first! > 0 && rest.every((one) => one === first);
        },
        { interval: 100, timeout: 4_000 },
      )
      .toBe(true);
    return { upstream, down, disconnects };
  }

  it('客戶端不讀：`down` 當下就放掉上游，不等客戶端', async () => {
    // 心跳拉到很長：這段時間裡能收掉上游的只有 `down`。
    const { upstream, down, disconnects } = await stuckClient(600_000);
    expect(upstream.closed).toEqual([]);
    down('t1', 'memory');
    await expect.poll(() => upstream.closed.length, { timeout: 2_000 }).toBe(1);
    expect(disconnects).toEqual([]);
  });

  it('客戶端不讀：卡住的那條線由心跳淘汰收掉', async () => {
    // 心跳的鐘由測試推：拍子什麼時候來跟機器快慢無關。
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    cleanups.push(() => {
      vi.useRealTimers();
    });
    const { upstream, down, disconnects } = await stuckClient(1_000);
    down('t1', 'memory');
    await expect.poll(() => upstream.closed.length).toBe(1);
    // 漏滿 `MAX_MISSED_HEARTBEATS` 拍之後的那一拍淘汰。
    await vi.advanceTimersByTimeAsync(MAX_MISSED_HEARTBEATS * 1_000);
    expect(disconnects).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(disconnects).toHaveLength(1);
  });

  it('WebSocket mux 的客戶端用光額度：上游照樣當下放掉；給了額度先收到框、再收到 end', async () => {
    const upstream = await conversation();
    const { handler, down } = front(() => upstream.socket);
    const server = await startWireServer({
      handler,
      port: 0,
      mux: handler,
      muxLimits: { windowChars: 1 },
    });
    const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}${WIRE_MUX_PATH}`, {
      headers: { origin: server.url },
    });
    cleanups.push(async () => {
      socket.terminate();
      await server.close();
    });
    const messages: { t: string; text?: string }[] = [];
    socket.on('message', (raw) => messages.push(JSON.parse(String(raw)) as { t: string }));
    await new Promise((resolve) => socket.once('open', resolve));
    socket.send(
      JSON.stringify({
        t: 'open',
        id: 'a',
        method: 'POST',
        path: '/threads/t1/stream',
        body: '{}',
      }),
    );
    // 第一塊就把額度用完。
    await expect.poll(() => messages.map(({ t }) => t)).toEqual(['head', 'data']);

    down('t1', 'memory');
    await expect.poll(() => upstream.closed.length, { timeout: 2_000 }).toBe(1);
    expect(messages).toHaveLength(2);
    socket.send(JSON.stringify({ t: 'credit', id: 'a', chars: 10_000 }));
    await expect.poll(() => messages.map(({ t }) => t)).toEqual(['head', 'data', 'data', 'end']);
    expect(messages[2]!.text).toContain('event: process/down');
  });
});

describe('開線時對話行程沒起來', () => {
  it.each(THREAD_DEATH_CAUSES)('%s：回 thread_process_down 帶 cause', async (cause) => {
    const { handler } = front(() => ({ down: cause }));
    const body = (await (await open(handler)).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ type: 'error', error: 'thread_process_down', cause });
    expect(body['message']).toContain('serve 的日誌');
    expect(body['message']).toContain('稽核檔');
  });

  it('shutdown：照舊回 server_closing，不帶 cause', async () => {
    const { handler } = front(() => ({ down: 'shutdown' }));
    const body = (await (await open(handler)).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ type: 'error', error: 'server_closing' });
    expect(body).not.toHaveProperty('cause');
  });
});

describe('切框', () => {
  const text = (bytes: Uint8Array | undefined) =>
    bytes === undefined ? undefined : Buffer.from(bytes).toString();

  it.each([
    ['沒有框尾：整塊留著', ['xy'], [undefined], 'xy'],
    ['剛好一顆框：沒有尾巴', ['a\n\n'], ['a\n\n'], undefined],
    ['框尾之後還有字：留到下一塊', ['a\n\nb'], ['a\n\n'], 'b'],
    ['兩個換行拆在兩塊', ['a\n', '\nb'], [undefined, 'a\n\n'], 'b'],
    ['前一塊停在換行、下一塊不是換行', ['a\n', 'b'], [undefined, undefined], 'a\nb'],
    ['下一塊以換行開頭、前一塊不是停在換行', ['a', '\nb'], [undefined, undefined], 'a\nb'],
  ])('%s', (_name, chunks, taken, rest) => {
    const frames = frameCutter();
    expect(chunks.map((chunk) => text(frames.take(Buffer.from(chunk))))).toEqual(taken);
    expect(text(frames.rest())).toBe(rest);
  });
});

describe('哪些死因要讓客戶端知道', () => {
  it.each(['evicted', 'shutdown'] as const)('%s 不讓', (cause) => {
    expect(threadDeathCause(cause)).toBeUndefined();
  });

  it.each(THREAD_DEATH_CAUSES)('%s 原樣交出', (cause) => {
    expect(threadDeathCause(cause)).toBe(cause);
  });
});

/** 直接包一條手上拿得到上游的下行，順序與讀取時機都由測試決定。 */
function wrapped(socketOf = 's', waitMs?: number) {
  const downlinks = new FrontDownlinks({
    socketOf: () => socketOf,
    ...(waitMs !== undefined && { waitMs }),
  });
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  const response = downlinks.wrap(
    't1',
    's',
    new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          upstream = controller;
        },
      }),
    ),
    new AbortController().signal,
  );
  return { downlinks, upstream, response };
}

/** 讀到收線，回每一塊的字。 */
async function chunksOf(response: Response): Promise<string[]> {
  const chunks: string[] = [];
  for await (const chunk of response.body!) chunks.push(Buffer.from(chunk).toString());
  return chunks;
}

const settled = (promise: Promise<unknown>) =>
  Promise.race([promise.then(() => true), pause(200).then(() => false)]);

describe('下行登記本身', () => {
  it('沒給上限：用預設值，不會一收到上游結束就收線', async () => {
    const { downlinks, upstream, response } = wrapped();
    const read = chunksOf(response);
    upstream.close();
    expect(await settled(read)).toBe(false);
    downlinks.down('s', 'memory');
    expect((await read).join('')).toContain('event: process/down');
  });

  it('沒有本文的回應原樣交回', () => {
    const downlinks = new FrontDownlinks({ socketOf: () => 's' });
    const response = new Response(null);
    expect(downlinks.wrap('t1', 's', response, new AbortController().signal)).toBe(response);
  });

  it('監督行程已經不說這條 thread 在這個 socket 上：上游結束就收，不等', async () => {
    const { upstream, response } = wrapped('換掉了', 60_000);
    const read = chunksOf(response);
    upstream.close();
    expect(await settled(read)).toBe(true);
  });

  it('沒有下行的 socket 收到 `down`：什麼都不做', () => {
    const downlinks = new FrontDownlinks({ socketOf: () => 's' });
    expect(() => downlinks.down('s', 'crash')).not.toThrow();
  });

  it('同一個 socket 上有一條先收掉，剩下的照樣收得到', async () => {
    const downlinks = new FrontDownlinks({ socketOf: () => 's' });
    const open = () =>
      downlinks.wrap('t1', 's', new Response(new ReadableStream()), new AbortController().signal);
    const gone = open();
    const kept = chunksOf(open());
    await gone.body!.cancel();
    downlinks.down('s', 'memory');
    expect((await kept).join('')).toContain('event: process/down');
  });

  it('上游出錯後扣著、客戶端還沒讀走框時 `down` 到：框不能被丟掉', async () => {
    const { downlinks, upstream, response } = wrapped('s', 60_000);
    const reader = response.body!.getReader();
    upstream.enqueue(Buffer.from(FIRST));
    await reader.read();
    upstream.error(new Error('斷了'));
    await pause(20);
    downlinks.down('s', 'memory');
    await pause(20);
    expect(Buffer.from((await reader.read()).value!).toString()).toContain('event: process/down');
    expect((await reader.read()).done).toBe(true);
  });

  it('上游一塊資料跟 `down` 同時到：那塊丟掉，框照樣交到', async () => {
    const { downlinks, upstream, response } = wrapped('s', 60_000);
    const reader = response.body!.getReader();
    await pause(20);
    // 同一段同步執行裡先給資料、再給 `down`：讀上游的那一次已經兌現，接手時線已經收了。
    upstream.enqueue(Buffer.from(FIRST));
    downlinks.down('s', 'memory');
    // 等那一次接手跑完才讀：先讀的話，框在它動手之前就被拿走了。
    await pause(20);
    expect(Buffer.from((await reader.read()).value!).toString()).toContain('event: process/down');
    expect((await reader.read()).done).toBe(true);
  });

  it('上游出錯、一直沒有 `down`：錯誤照樣往下傳', async () => {
    const { upstream, response } = wrapped('s', 50);
    const read = chunksOf(response);
    upstream.error(new Error('斷了'));
    await expect(read).rejects.toThrow('斷了');
  });

  it('乾淨結束、沒有尾巴：交出去的每一塊都是位元組', async () => {
    const { upstream, response } = wrapped('s', 50);
    const read = chunksOf(response);
    upstream.enqueue(Buffer.from(FIRST));
    upstream.close();
    expect(await read).toEqual([FIRST]);
  });
});

describe('不是事件流的回應', () => {
  it.each([
    ['JSON', { 'content-type': 'application/json' }],
    ['沒有 content-type', {}],
  ])('下行路由回 %s：不扣，原樣交出', async (_name, headers) => {
    const upstream = await conversation((response) => {
      response.writeHead(409, headers);
      response.end('{"error":"x"}');
    });
    const { handler } = front(() => upstream.socket);
    const response = await open(handler);
    const read = response.text();
    expect(await settled(read)).toBe(true);
    expect(await read).toBe('{"error":"x"}');
    expect(response.status).toBe(409);
  });
});
