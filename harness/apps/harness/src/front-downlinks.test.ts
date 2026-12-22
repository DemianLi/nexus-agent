/**
 * 對話行程死掉時，前台對轉送中的下行做什麼。對話行程換成 Unix socket 上的假 HTTP 伺服器、監督行程的 `down` 由測試決定什麼時候餵，
 * 所以「上游先斷、`down` 後到」這類順序是定死的，不靠運氣。`createFrontWireHandler`、轉送器、下行登記與控制面解碼都是真的。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { decodeSseStream, THREAD_DEATH_CAUSES, type Event } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import type { StreamRecord } from './embed/audit.js';
import { FrontDownlinks } from './front-downlinks.js';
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
import { startWireServer } from './wire-server.js';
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
async function conversation() {
  const dir = await mkdtemp(join(tmpdir(), 'fd-'));
  const socket = join(dir, 'c.sock');
  const responses: ServerResponse[] = [];
  const closed: ServerResponse[] = [];
  const server = createServer((_request, response) => {
    responses.push(response);
    response.once('close', () => closed.push(response));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(': connected\n\n');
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
    expect(line.events[1]).toMatchObject({
      type: 'event',
      params: { namespace: [], data: { cause: 'memory' } },
    });
    expect(line.events[1]).not.toHaveProperty('seq');
    expect(line.events[1]).not.toHaveProperty('event_id');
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
    const line = follow(await open(handler));
    await expect.poll(() => upstream.responses.length).toBe(1);
    upstream.responses[0]!.destroy();
    await pause();

    down('t1', cause);
    await line.done;
    expect(line.events).toEqual([]);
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

  it('客戶端不讀：`down` 當下就放掉上游，卡住的那條線由心跳淘汰收掉', async () => {
    const upstream = await conversation();
    const { handler, down } = front(() => upstream.socket);
    const disconnects: string[] = [];
    const server = await startWireServer({
      handler,
      port: 0,
      heartbeatIntervalMs: 100,
      warnDisconnect: (message) => disconnects.push(message),
    });
    cleanups.push(() => server.close());
    const client = httpRequest(`${server.url}/threads/t1/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    client.on('error', () => undefined);
    client.on('response', (response) => {
      response.on('error', () => undefined);
      response.pause();
    });
    client.end('{}');
    cleanups.push(() => {
      client.destroy();
    });
    await expect.poll(() => upstream.responses.length).toBe(1);
    const big = `event: x\ndata: "${'x'.repeat(64 * 1024)}"\n\n`;
    for (let sent = 0; sent < 256; sent += 1) upstream.responses[0]!.write(big);
    await pause(20);

    down('t1', 'memory');
    await expect.poll(() => upstream.closed.length, { timeout: 2_000 }).toBe(1);
    await expect.poll(() => disconnects.length, { timeout: 5_000 }).toBeGreaterThan(0);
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
