/**
 * 前台的轉送與嵌入版的兩道檢查。對話行程換成 Unix socket 上的假 HTTP 伺服器、監督行程換成記憶體裡的控制通道，
 * 轉送器與 `createFrontWireHandler` 是真的：`per-thread.integration.test.ts` 在沒有監督行程執行檔的機器上跳過，這一支照樣跑。
 */

import { mkdtemp, rename, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { PassThrough } from 'node:stream';

import { parseUnknownOutcomeParams, THREAD_NOT_OWNED } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AccessRecord, StreamRecord } from './embed/audit.js';
import type { EmbedCookieVerdict } from './embed/session.js';
import {
  EMBED_REFUSED_HEADER,
  FRONT_CLOSING_HEADER,
  forwardedPrincipal,
  PRINCIPAL_HEADER,
} from './forwarded-principal.js';
import { FrontDownlinks } from './front-downlinks.js';
import { FrontForwarder } from './front-forward.js';
import { loopbackRequest } from './fixtures.js';
import {
  createFrontWireHandler,
  flushLiveThreadsOverSocket,
  readCommand,
  threadAccessOverSocket,
  threadActivityOverSocket,
} from './front-wire.js';
import { SupervisorClient } from './supervisor-client.js';
import {
  decodeFrontRequest,
  encodeFrontEvent,
  encodeFrontRequest,
  frame,
  MAX_FRAME,
  PROTOCOL_VERSION,
  takeFrames,
  type FrontEvent,
  type FrontRequest,
  type Receipt,
  type UnknownOutcomeResult,
} from './supervisor-protocol.js';

vi.mock('@nexus/wire', async (original) => {
  const wire = await original<typeof import('@nexus/wire')>();
  return { ...wire, parseUnknownOutcomeParams: vi.fn(wire.parseUnknownOutcomeParams) };
});

/** 監督行程一起來就送的那顆 `hello`。 */
const HELLO = frame(
  encodeFrontEvent({
    type: 'hello',
    version: PROTOCOL_VERSION,
    token: '00112233445566778899aabbccddeeff',
  }),
);
import { ThreadOrganization } from './thread-organization.js';
import { createWireHandler, internalThreadPath } from './wire-handler.js';
import type { IdleSweepingWireHandler } from './wire-handler.js';
import { OWNER_PRINCIPAL } from './wire-principal.js';
import type { AccountPrincipal, EmbedPrincipal, WirePrincipal } from './wire-principal.js';

const ALICE: EmbedPrincipal = {
  kind: 'embed',
  embedder: 'crm',
  subject: 'alice',
  userId: 'u-alice',
  sessionIdSha256: 'a'.repeat(64),
};

const cleanups: (() => Promise<void> | void)[] = [];

const noHold = () => new FrontDownlinks({ socketOf: () => undefined });

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 假的對話行程：`handle` 決定怎麼回；每個請求的標頭與連線關掉的時刻都記下來。 */
async function conversation(handle: (request: IncomingMessage, response: ServerResponse) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'front-wire-'));
  const socket = join(dir, 'c.sock');
  const seen: IncomingMessage[] = [];
  const closed: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request);
    request.socket.once('close', () => closed.push(request.url ?? ''));
    handle(request, response);
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { socket, seen, closed };
}

/** 監督行程那一端：每個 `ensure` 都回同一個 socket 的 `up`；收到的 thread id、打開方式、`release` 各記在 `ensured`、`modes`、`released`。 */
function supervisorAnswering(
  socket: string,
  ensured: string[] = [],
  modes: string[] = [],
  released: string[] = [],
  shared: boolean[] = [],
): SupervisorClient {
  const input = new PassThrough();
  const output = new PassThrough();
  let pending = Buffer.alloc(0);
  output.on('data', (chunk: Buffer) => {
    const taken = takeFrames(Buffer.concat([pending, chunk]));
    pending = Buffer.from(taken.rest);
    for (const payload of taken.frames) {
      const request = decodeFrontRequest(payload);
      if (request.type === 'ensure') {
        ensured.push(request.threadId);
        modes.push(request.open);
        shared.push(request.sharedRoot);
        input.write(frame(encodeFrontEvent({ type: 'up', threadId: request.threadId, socket })));
      }
      if (request.type === 'release') released.push(request.threadId);
    }
  });
  const client = new SupervisorClient({ input, output });
  input.write(HELLO);
  cleanups.push(() => {
    input.end();
  });
  return client;
}

function front(
  socket: string,
  verdict: () => EmbedCookieVerdict,
  ensured: string[] = [],
  holdOpened: Promise<void> = Promise.resolve(),
) {
  const streams: StreamRecord[] = [];
  const access: AccessRecord[] = [];
  const modes: string[] = [];
  const released: string[] = [];
  const forwarder = new FrontForwarder();
  cleanups.push(() => forwarder.close());
  const local = {
    admit: () => undefined,
    embedRefusal: async () => undefined,
    accountRefusal: async () => undefined,
    handle: async () => new Response('local', { status: 418 }),
    close: async () => {},
    stopAdmission: () => {},
  } as unknown as IdleSweepingWireHandler;
  const handler = createFrontWireHandler({
    downlinks: noHold(),
    local,
    supervisor: supervisorAnswering(socket, ensured, modes, released),
    forwarder,
    auth: { authenticate: () => ALICE },
    embedStreams: {
      recheck: verdict,
      intervalMs: 20,
      audit: () => ({
        recordStream: async (record) => {
          streams.push(record);
          if (record.outcome === 'opened') await holdOpened;
        },
        recordAccess: async (record) => {
          access.push(record);
        },
      }),
    },
  });
  return { handler, streams, access, modes, released };
}

describe('createFrontWireHandler 的嵌入版', () => {
  it('身分放進內部標頭往下傳；對話行程拒絕帶回的原因記成 access，轉給客戶端前刪掉', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, {
        'content-type': 'application/json',
        [EMBED_REFUSED_HEADER]: 'thread_not_owned',
      });
      response.end('{"type":"error"}');
    });
    const { handler, access } = front(upstream.socket, () => ({ ok: true, principal: ALICE }));
    const response = await handler.handle(
      new Request('http://nexus.test/embed/threads/t1/history', {
        headers: { cookie: 'nexus_embed=x', [PRINCIPAL_HEADER]: 'forged' },
      }),
    );
    expect(response.headers.get(EMBED_REFUSED_HEADER)).toBeNull();
    expect(upstream.seen[0]?.headers.cookie).toBeUndefined();
    const forwarded = new Headers(upstream.seen[0]?.headers as Record<string, string>);
    expect(forwarded.get(PRINCIPAL_HEADER)).not.toBe('forged');
    expect(forwardedPrincipal(forwarded)).toEqual(ALICE);
    expect(access).toEqual([
      expect.objectContaining({
        outcome: 'refused',
        subject: 'alice',
        threadId: 't1',
        route: 'history',
        reason: 'thread_not_owned',
      }),
    ]);
  });

  it('轉送中的下行重驗沒過：2 秒內切掉、往對話行程的連線一起斷，稽核記 opened 與 cut', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(': connected\n\n');
    });
    let verdict: EmbedCookieVerdict = { ok: true, principal: ALICE };
    const { handler, streams } = front(upstream.socket, () => verdict);
    const response = await handler.handle(
      new Request('http://nexus.test/embed/threads/t1/stream', {
        method: 'POST',
        headers: { cookie: 'nexus_embed=x', 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(': connected\n\n');
    expect(streams.map(({ outcome }) => outcome)).toEqual(['opened']);

    verdict = { ok: false, reason: 'not_mapped' };
    const revokedAt = Date.now();
    await expect(reader.read()).rejects.toThrow('not_mapped');
    expect(Date.now() - revokedAt).toBeLessThan(2000);
    expect(streams.map(({ outcome }) => outcome)).toEqual(['opened', 'cut']);
    expect(streams[1]).toMatchObject({ reason: 'not_mapped', threadId: 't1' });
    await expect.poll(() => upstream.closed).toEqual(['/embed/threads/t1/stream']);
  });
});

describe('createFrontWireHandler 的打開方式', () => {
  it.each([
    ['一般路由', '/threads/t1', {}],
    ['嵌入路由', '/embed/threads/t1', { cookie: 'nexus_embed=x' }],
  ])('%s：開下行與讀歷史用 read-only，送指令用 run', async (_name, path, headers) => {
    const upstream = await conversation((request, response) => {
      if (request.url?.endsWith('/stream') === true) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(': connected\n\n');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 1, result: {} }));
    });
    const { handler, modes } = front(upstream.socket, () => ({ ok: true, principal: ALICE }));
    const stream = await handler.handle(
      new Request(`http://nexus.test${path}/stream`, { method: 'POST', headers, body: '{}' }),
    );
    expect(stream.status).toBe(200);
    await stream.body?.cancel();
    await handler.handle(new Request(`http://nexus.test${path}/history`, { headers }));
    await handler.handle(
      new Request(`http://nexus.test${path}/commands/run.start`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 1, method: 'run.start', params: { text: 'hi' } }),
      }),
    );
    expect(modes).toEqual(['read-only', 'read-only', 'run']);
  });
});

describe('createFrontWireHandler 的可寫根', () => {
  it('開行程時照 usesSharedRoot 逐條帶 sharedRoot', async () => {
    const upstream = await conversation((_request, response) => response.end('{}'));
    const shared: boolean[] = [];
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    const handler = createFrontWireHandler({
      downlinks: noHold(),
      local: {
        admit: () => undefined,
        embedRefusal: async () => undefined,
        accountRefusal: async () => undefined,
        handle: async () => new Response('local', { status: 418 }),
        close: async () => {},
        stopAdmission: () => {},
      } as unknown as IdleSweepingWireHandler,
      supervisor: supervisorAnswering(upstream.socket, [], [], [], shared),
      forwarder,
      auth: { authenticate: () => OWNER_PRINCIPAL },
      usesSharedRoot: async (threadId) => threadId === 'old',
    });
    for (const thread of ['old', 'new']) {
      await (
        await handler.handle(new Request(`http://nexus.test/threads/${thread}/history`))
      ).text();
    }
    expect(shared).toEqual([true, false]);
  });

  it('沒給 usesSharedRoot：每一條都不是舊對話', async () => {
    const upstream = await conversation((_request, response) => response.end('{}'));
    const shared: boolean[] = [];
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    const handler = createFrontWireHandler({
      downlinks: noHold(),
      local: {
        admit: () => undefined,
        embedRefusal: async () => undefined,
        accountRefusal: async () => undefined,
        handle: async () => new Response('local', { status: 418 }),
        close: async () => {},
        stopAdmission: () => {},
      } as unknown as IdleSweepingWireHandler,
      supervisor: supervisorAnswering(upstream.socket, [], [], [], shared),
      forwarder,
      auth: { authenticate: () => OWNER_PRINCIPAL },
    });
    await (await handler.handle(new Request('http://nexus.test/threads/t/history'))).text();
    expect(shared).toEqual([false]);
  });
});

describe('createFrontWireHandler 的 release', () => {
  it.each([
    ['一般路由', '/threads/t1', {}],
    ['嵌入路由', '/embed/threads/t1', { cookie: 'nexus_embed=x' }],
  ])(
    '%s：這條 thread 最後一條下行收掉才 release，讀歷史不 release',
    async (_name, path, headers) => {
      const upstream = await conversation((request, response) => {
        if (request.url?.endsWith('/stream') === true) {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write(': connected\n\n');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
      const { handler, released } = front(upstream.socket, () => ({ ok: true, principal: ALICE }));
      const open = () =>
        handler.handle(
          new Request(`http://nexus.test${path}/stream`, { method: 'POST', headers, body: '{}' }),
        );
      const first = await open();
      const second = await open();
      await (
        await handler.handle(new Request(`http://nexus.test${path}/history`, { headers }))
      ).text();
      await first.body!.cancel();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(released).toEqual([]);
      await second.body!.cancel();
      await expect.poll(() => released).toEqual(['t1']);
    },
  );

  it('對話行程那頭把下行結束了，照樣算收掉', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(': bye\n\n');
    });
    const { handler, released } = front(upstream.socket, () => ({ ok: true, principal: ALICE }));
    const response = await handler.handle(
      new Request('http://nexus.test/threads/t1/stream', { method: 'POST', body: '{}' }),
    );
    await response.text();
    await expect.poll(() => released).toEqual(['t1']);
  });
});

describe('createFrontWireHandler 的內部路由', () => {
  it('客戶端打 /internal/threads/…：前台本地答，不轉給對話行程', async () => {
    const upstream = await conversation((_request, response) => response.end('{}'));
    const ensured: string[] = [];
    const { handler } = front(upstream.socket, () => ({ ok: true, principal: ALICE }), ensured);
    for (const [action, method] of [
      ['plugins', 'GET'],
      ['activity', 'GET'],
      ['turn-failures', 'GET'],
      ['plugin-failures', 'GET'],
      ['plugin-failures', 'POST'],
      ['stop', 'POST'],
      ['fork-seed', 'POST'],
      ['fork-adopt', 'POST'],
      ['flush', 'POST'],
    ] as const) {
      const response = await handler.handle(
        new Request(`http://nexus.test/internal/threads/t1/${action}`, {
          method,
          ...(method === 'POST' && { body: '{"id":1,"fork":{"sourceHeader":{},"seed":[]}}' }),
        }),
      );
      expect(response.status).toBe(418);
    }
    expect(ensured).toEqual([]);
    expect(upstream.seen).toEqual([]);
  });
});

describe('createFrontWireHandler 的分叉（設計 §4-3）', () => {
  const FORK = { sourceHeader: { id: 'src' }, seed: [{ type: 'turn/end', seq: 0 }] };

  /** 假的對話行程：`fork-seed` 回 `seed`，`fork-adopt` 回成功；收到的路徑、本文、身分標頭照順序記下來。 */
  async function forkingConversation(seed: unknown) {
    const calls: { url: string; body: string; principal: string | undefined }[] = [];
    const upstream = await conversation((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => (body += chunk));
      request.on('end', () => {
        const principal = request.headers[PRINCIPAL_HEADER];
        calls.push({
          url: request.url ?? '',
          body,
          principal: typeof principal === 'string' ? principal : undefined,
        });
        response.writeHead(200, { 'content-type': 'application/json' });
        if (request.url?.endsWith('/fork-seed') === true) response.end(JSON.stringify(seed));
        else {
          const { id } = JSON.parse(body) as { id: number };
          response.end(
            JSON.stringify({
              id,
              type: 'success',
              result: { ok: true, value: { threadId: 'child-1' } },
            }),
          );
        }
      });
    });
    return { upstream, calls };
  }

  function forkRequest(path = '/threads/src'): Request {
    return new Request(`http://nexus.test${path}/commands/thread.fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 9, method: 'thread.fork', params: { messageId: 'm1' } }),
    });
  }

  function forkFront(
    socket: string,
    ensured: string[],
    shared: boolean[] = [],
    usesSharedRoot?: (threadId: string) => Promise<boolean>,
  ) {
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    const modes: string[] = [];
    const local = {
      admit: () => undefined,
      embedRefusal: async () => undefined,
      handle: async () => new Response('local', { status: 418 }),
      close: async () => {},
      stopAdmission: () => {},
    } as unknown as IdleSweepingWireHandler;
    const onForwarded: string[] = [];
    const handler = createFrontWireHandler({
      downlinks: noHold(),
      local,
      supervisor: supervisorAnswering(socket, ensured, modes, [], shared),
      ...(usesSharedRoot !== undefined && { usesSharedRoot }),
      forwarder,
      auth: { authenticate: () => OWNER_PRINCIPAL },
      newThreadId: () => 'child-1',
      onForwarded: (threadId) => onForwarded.push(threadId),
    });
    return { handler, modes, onForwarded };
  }

  it('來源用 read-only 開、向它要 seed；分得出去才替子 thread 用 run 開、交給它建；內部路由不帶身分標頭', async () => {
    const { upstream, calls } = await forkingConversation({ fork: FORK });
    const ensured: string[] = [];
    const { handler, modes, onForwarded } = forkFront(upstream.socket, ensured);
    const response = await handler.handle(forkRequest());
    expect(await response.json()).toEqual({
      id: 9,
      type: 'success',
      result: { ok: true, value: { threadId: 'child-1' } },
    });
    expect(ensured).toEqual(['src', 'child-1']);
    expect(modes).toEqual(['read-only', 'run']);
    expect(calls.map(({ url }) => url)).toEqual([
      '/internal/threads/src/fork-seed',
      '/internal/threads/child-1/fork-adopt',
    ]);
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ id: 9, params: { messageId: 'm1' } });
    expect(JSON.parse(calls[1]!.body)).toEqual({ id: 9, fork: FORK });
    expect(calls.map(({ principal }) => principal)).toEqual([undefined, undefined]);
    expect(onForwarded).toEqual(['child-1']);
  });

  it('舊 thread 的分叉：子 thread 還沒有 header，照抄來源的判斷開它的行程', async () => {
    const { upstream } = await forkingConversation({ fork: FORK });
    const shared: boolean[] = [];
    const asked: string[] = [];
    const { handler } = forkFront(upstream.socket, [], shared, async (threadId) => {
      asked.push(threadId);
      return threadId === 'src';
    });
    await (await handler.handle(forkRequest())).text();
    expect(shared).toEqual([true, true]);
    expect(asked).toEqual(['src']);
  });

  it('分不出去：原樣回來源行程的那一份，不替子 thread 開行程', async () => {
    const answer = {
      id: 9,
      type: 'success',
      result: { ok: false, error: { code: 'fork_unavailable' } },
    };
    const { upstream, calls } = await forkingConversation({ answer });
    const ensured: string[] = [];
    const { handler } = forkFront(upstream.socket, ensured);
    expect(await (await handler.handle(forkRequest())).json()).toEqual(answer);
    expect(ensured).toEqual(['src']);
    expect(calls).toHaveLength(1);
  });

  it('停准入之後回 server_closing，不開任何行程', async () => {
    const { upstream, calls } = await forkingConversation({ fork: FORK });
    const ensured: string[] = [];
    const { handler } = forkFront(upstream.socket, ensured);
    handler.stopAdmission();
    expect(await (await handler.handle(forkRequest())).json()).toMatchObject({
      id: 9,
      error: 'server_closing',
    });
    expect(ensured).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('嵌入路由的分叉照一般轉送，不走內部路由', async () => {
    const { upstream, calls } = await forkingConversation({ fork: FORK });
    const ensured: string[] = [];
    const { handler } = forkFront(upstream.socket, ensured);
    await (await handler.handle(forkRequest('/embed/threads/src'))).text();
    expect(calls.map(({ url }) => url)).toEqual(['/embed/threads/src/commands/thread.fork']);
  });
});

describe('createFrontWireHandler 的 @ 會話候選', () => {
  it('前台冷讀磁碟答，不為一份清單起對話行程', async () => {
    const upstream = await conversation((_request, response) => response.end('{}'));
    const ensured: string[] = [];
    const { handler } = front(upstream.socket, () => ({ ok: true, principal: ALICE }), ensured);
    const response = await handler.handle(
      new Request('http://nexus.test/threads/t1/session-references?query=a'),
    );
    expect(response.status).toBe(418);
    expect(ensured).toEqual([]);
    expect(upstream.seen).toEqual([]);
  });
});

describe('createFrontWireHandler 的 run.cancel 與評分', () => {
  function command(path: string, method: string, params: unknown): Request {
    return new Request(`http://nexus.test${path}/commands/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, method, params }),
    });
  }

  it.each([
    ['一般路由', '/threads/t1'],
    ['嵌入路由', '/embed/threads/t1'],
  ])('%s：沒有行程時 run.cancel 由前台本地答，不起行程', async (_name, path) => {
    const upstream = await conversation((_request, response) => response.end('{}'));
    const ensured: string[] = [];
    const { handler } = front(upstream.socket, () => ({ ok: true, principal: ALICE }), ensured);
    const response = await handler.handle(command(path, 'run.cancel', {}));
    expect(response.status).toBe(418);
    expect(ensured).toEqual([]);
    expect(upstream.seen).toEqual([]);
  });

  it.each([
    ['一般路由', '/threads/t1'],
    ['嵌入路由', '/embed/threads/t1'],
  ])('%s：沒有行程時評分照樣轉給對話行程（要寫那條的日誌）', async (_name, path) => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"id":1}');
    });
    const ensured: string[] = [];
    const { handler } = front(upstream.socket, () => ({ ok: true, principal: ALICE }), ensured);
    const response = await handler.handle(
      command(path, 'feedback.record', { targetId: 'm1', rating: 'up' }),
    );
    expect(response.status).toBe(200);
    expect(ensured).toEqual(['t1']);
    expect(upstream.seen.map(({ url }) => url)).toEqual([`${path}/commands/feedback.record`]);
  });
});

describe('createFrontWireHandler 的收尾（#1787）', () => {
  function command(path: string, method: string, params: unknown): Request {
    return new Request(`http://nexus.test${path}/commands/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 7, method, params }),
    });
  }

  it.each([
    ['一般路由', '/threads/t1'],
    ['嵌入路由', '/embed/threads/t1'],
  ])(
    '%s：stopAdmission 之後，沒有行程的 run.start 與 subagent.send 回 server_closing，不起行程',
    async (_name, path) => {
      const upstream = await conversation((_request, response) => response.end('{}'));
      const ensured: string[] = [];
      const { handler } = front(upstream.socket, () => ({ ok: true, principal: ALICE }), ensured);
      handler.stopAdmission();
      for (const [method, params] of [
        ['run.start', { text: 'hi' }],
        ['subagent.send', { runId: 'r1', text: 'hi' }],
      ] as const) {
        const response = await handler.handle(command(path, method, params));
        expect(await response.json()).toMatchObject({ id: 7, error: 'server_closing' });
      }
      expect(ensured).toEqual([]);
      expect(upstream.seen).toEqual([]);
    },
  );

  it('有行程的照轉，停准入之後帶標頭（對話行程照它擋這一個請求）；之前客戶端自己帶的被刪掉', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"id":7}');
    });
    const { handler } = front(upstream.socket, () => ({ ok: true, principal: ALICE }));
    const spoofed = command('/threads/t1', 'run.start', { text: '窗前' });
    spoofed.headers.set(FRONT_CLOSING_HEADER, '1');
    await handler.handle(spoofed);
    handler.stopAdmission();
    const response = await handler.handle(command('/threads/t1', 'run.start', { text: '窗內' }));
    expect(response.status).toBe(200);
    expect(upstream.seen.map((request) => request.headers[FRONT_CLOSING_HEADER])).toEqual([
      undefined,
      '1',
    ]);
  });

  it('監督行程答 shutdown：回 server_closing，不是 unknown_error', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let pending = Buffer.alloc(0);
    output.on('data', (chunk: Buffer) => {
      const taken = takeFrames(Buffer.concat([pending, chunk]));
      pending = Buffer.from(taken.rest);
      for (const payload of taken.frames) {
        const request = decodeFrontRequest(payload);
        if (request.type === 'ensure') {
          input.write(
            frame(
              encodeFrontEvent({ type: 'down', threadId: request.threadId, cause: 'shutdown' }),
            ),
          );
        }
      }
    });
    input.write(HELLO);
    cleanups.push(() => {
      input.end();
    });
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    const handler = createFrontWireHandler({
      downlinks: noHold(),
      local: {
        admit: () => undefined,
        stopAdmission: () => {},
      } as unknown as IdleSweepingWireHandler,
      supervisor: new SupervisorClient({ input, output }),
      forwarder,
      auth: { authenticate: () => ALICE },
    });
    const response = await handler.handle(command('/threads/t1', 'run.start', { text: 'hi' }));
    expect(await response.json()).toMatchObject({ id: 7, error: 'server_closing' });
  });
});

describe('createFrontWireHandler 的轉送失敗', () => {
  /**
   * 同一條連線的第二個請求由 `second` 處理，第一個照常答：對話行程關掉閒置連線時，請求剛好送在那一條上就是這樣。
   * `executed` 是對方執行過的請求。
   */
  async function secondOnConnection(
    second: (request: IncomingMessage) => void,
  ): Promise<{ socket: string; executed: string[] }> {
    const executed: string[] = [];
    const used = new WeakSet<object>();
    const { socket } = await conversation((request, response) => {
      if (used.has(request.socket)) {
        second(request);
        return;
      }
      used.add(request.socket);
      executed.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        request.url?.endsWith('/activity') === true
          ? '{"activity":[]}'
          : request.url?.endsWith('/access') === true
            ? '{"access":{"profile":"full"}}'
            : '{"type":"success","id":7,"result":{}}',
      );
    });
    return { socket, executed };
  }

  function command(path: string, method: string, params: unknown): Request {
    return new Request(`http://nexus.test${path}/commands/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 7, method, params }),
    });
  }

  const hangUp = (request: IncomingMessage): void => void request.socket.destroy();

  /** 上一個請求的連線放回去要再走幾輪事件迴圈；馬上送下一個的話，會重用連線的寫法也可能剛好開新的。 */
  const connectionReleased = () => new Promise((resolve) => setTimeout(resolve, 50));

  it('對方對同一條連線的第二個請求直接斷線：先 activity 再 access 都成功，各執行一次', async () => {
    const { socket, executed } = await secondOnConnection(hangUp);
    const { client } = supervisorWithLive([['t1', socket]]);
    await vi.waitFor(() => expect(client.liveThreads()).toHaveLength(1));
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());

    expect(await threadActivityOverSocket(client, forwarder).activity('t1')).toEqual([]);
    await connectionReleased();
    expect(await threadAccessOverSocket(client, forwarder)('t1')).toEqual({ profile: 'full' });
    expect(executed).toEqual(['/internal/threads/t1/activity', '/internal/threads/t1/access']);
  });

  it('對方對同一條連線的第二個請求直接斷線：接著的 run.start 成功，只執行一次', async () => {
    const { socket, executed } = await secondOnConnection(hangUp);
    const { handler } = front(socket, () => ({ ok: true, principal: ALICE }));

    await (await handler.handle(new Request('http://nexus.test/threads/t1/history'))).text();
    await connectionReleased();
    const started = await handler.handle(command('/threads/t1', 'run.start', { text: 'hi' }));
    expect(await started.json()).toMatchObject({ type: 'success', id: 7 });
    expect(executed).toEqual(['/threads/t1/history', '/threads/t1/commands/run.start']);
  });

  type Handler = ReturnType<typeof front>['handler'];
  const LABEL = {
    turnSeq: 3,
    topic: 'policy',
    status: 'answered' as const,
    topicsVersion: 1,
    by: 'dev',
  };
  /** 前台送出一個請求的兩條路：轉客戶端的，與自己打內部路由的。後兩格是失敗時的回值、對方收到的路徑。 */
  const SENDS: [string, (handler: Handler) => Promise<unknown>, unknown, string][] = [
    [
      '轉客戶端的請求',
      async (handler) =>
        (await handler.handle(command('/threads/t1', 'run.start', { text: 'hi' }))).json(),
      { type: 'error', id: 7, error: 'unknown_error' },
      '/threads/t1/commands/run.start',
    ],
    [
      '內部路由',
      (handler) => handler.turnLabels.correct('t1', LABEL),
      { ok: false, error: 'unavailable' },
      internalThreadPath('t1', 'label-correct'),
    ],
  ];

  /** 對方執行完一個請求才斷線；`/history` 照常答。`executed` 是對方執行過的請求。 */
  async function hangUpAfterExecuting(): Promise<{ socket: string; executed: string[] }> {
    const executed: string[] = [];
    const { socket } = await conversation((request, response) => {
      executed.push(request.url ?? '');
      if (request.url?.endsWith('/history') === true) response.end('{}');
      else request.socket.destroy();
    });
    return { socket, executed };
  }

  it.each(SENDS)('%s，對方執行完才斷線：回錯誤，不重送', async (_name, send, failure, url) => {
    const { socket, executed } = await hangUpAfterExecuting();
    const { handler } = front(socket, () => ({ ok: true, principal: ALICE }));

    // 先用過一條連線：「重用到舊連線才重送」的寫法也要擋。
    await (await handler.handle(new Request('http://nexus.test/threads/t1/history'))).text();
    await connectionReleased();
    expect(await send(handler)).toMatchObject(failure as object);
    // 重送要是晚一點才到，也要看得到。
    await connectionReleased();
    expect(executed).toEqual(['/threads/t1/history', url]);
  });

  it('封存時的 stop，對方執行完才斷線：拋錯，不重送', async () => {
    const { socket, executed } = await hangUpAfterExecuting();
    const { client } = supervisorWithLive([['t1', socket]]);
    await vi.waitFor(() => expect(client.liveThreads()).toHaveLength(1));
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    await expect(threadActivityOverSocket(client, forwarder, 200).stop('t1')).rejects.toThrow();
    await connectionReleased();
    expect(executed).toEqual([internalThreadPath('t1', 'stop')]);
  });

  it.each(SENDS)(
    '%s ECONNRESET（行程還在）：同一條 thread 開著的下行不受影響',
    async (_name, send, failure) => {
      let streamResponse: ServerResponse | undefined;
      const upstream = await conversation((request, response) => {
        if (request.url?.endsWith('/stream') !== true) {
          request.socket.destroy();
          return;
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: 1\n\n');
        streamResponse = response;
      });
      const { handler } = front(upstream.socket, () => ({ ok: true, principal: ALICE }));
      const stream = await handler.handle(
        new Request('http://nexus.test/threads/t1/stream', { method: 'POST', body: '{}' }),
      );
      const reader = stream.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: 1\n\n');

      expect(await send(handler)).toMatchObject(failure as object);

      streamResponse!.write('data: 2\n\n');
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: 2\n\n');
    },
  );

  /** 一個沒有行程在聽的路徑；`leftover` 是 socket 檔還留著（連線回 `ECONNREFUSED`，不留回 `ENOENT`）。 */
  async function deadSocket(leftover: boolean): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'front-wire-gone-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'c.sock');
    if (!leftover) return path;
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(join(dir, 'l.sock'), resolve));
    // 關掉時 Node 會刪它聽的那個路徑，先改名才留得下來。
    await rename(join(dir, 'l.sock'), path);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return path;
  }

  it.each(
    SENDS.flatMap(([name, send, failure]) =>
      [false, true].map(
        (leftover) =>
          [name, leftover ? 'ECONNREFUSED' : 'ENOENT', leftover, send, failure] as const,
      ),
    ),
  )(
    '%s，socket 那頭沒有行程（%s）：切掉整個 socket 的連線',
    async (_name, _code, leftover, send, failure) => {
      const forget = vi.spyOn(FrontForwarder.prototype, 'forget');
      cleanups.push(() => forget.mockRestore());
      const gone = await deadSocket(leftover);
      const { handler } = front(gone, () => ({ ok: true, principal: ALICE }));
      expect(await send(handler)).toMatchObject(failure as object);
      expect(forget).toHaveBeenCalledWith(gone);
    },
  );
});

describe('createFrontWireHandler 的嵌入下行收尾', () => {
  function embedStream(signal?: AbortSignal): Request {
    return new Request('http://nexus.test/embed/threads/t1/stream', {
      method: 'POST',
      headers: { cookie: 'nexus_embed=x', 'content-type': 'application/json' },
      body: '{}',
      ...(signal !== undefined && { signal }),
    });
  }

  it('寫 opened 的時候客戶端斷了：回 503、記 closed，不登記給重驗', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(': connected\n\n');
    });
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let rechecks = 0;
    const { handler, streams } = front(
      upstream.socket,
      () => {
        rechecks += 1;
        return { ok: true, principal: ALICE };
      },
      [],
      hold,
    );
    const controller = new AbortController();
    const pending = handler.handle(embedStream(controller.signal));
    await expect.poll(() => streams.map(({ outcome }) => outcome)).toEqual(['opened']);
    controller.abort();
    release();
    expect((await pending).status).toBe(503);
    expect(streams.map(({ outcome }) => outcome)).toEqual(['opened', 'closed']);
    expect(streams[1]).toMatchObject({ by: 'client' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(rechecks).toBe(0);
    await expect.poll(() => upstream.closed).toEqual(['/embed/threads/t1/stream']);
  });

  it('前台關機：還開著的嵌入下行記 closed（server），往對話行程的連線一起斷', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(': connected\n\n');
    });
    const { handler, streams } = front(upstream.socket, () => ({ ok: true, principal: ALICE }));
    const response = await handler.handle(embedStream());
    const reader = response.body!.getReader();
    await reader.read();
    await handler.close();
    await expect(reader.read()).rejects.toThrow('前台關機');
    expect(streams.map(({ outcome }) => outcome)).toEqual(['opened', 'closed']);
    expect(streams[1]).toMatchObject({ by: 'server' });
    await expect.poll(() => upstream.closed).toEqual(['/embed/threads/t1/stream']);
  });
});

/** 監督行程那一端：先講 `hello`，再對每一條送一顆 `up`（同前台重起時補講）。前台送出的框除了 `hello` 都記在 `requests`。 */
function supervisorWithLive(live: readonly (readonly [string, string])[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const requests: string[] = [];
  let pending = Buffer.alloc(0);
  output.on('data', (chunk: Buffer) => {
    const taken = takeFrames(Buffer.concat([pending, chunk]));
    pending = Buffer.from(taken.rest);
    for (const payload of taken.frames) {
      const request = decodeFrontRequest(payload);
      if (request.type !== 'hello') requests.push(request.type);
    }
  });
  const client = new SupervisorClient({ input, output });
  input.write(HELLO);
  for (const [threadId, socket] of live) {
    input.write(frame(encodeFrontEvent({ type: 'up', threadId, socket })));
  }
  cleanups.push(() => {
    input.end();
  });
  return { client, requests };
}

describe('搜尋前請活著的對話行程排空（#2689）', () => {
  async function liveTable(client: SupervisorClient, count: number): Promise<void> {
    await vi.waitFor(() => expect(client.liveThreads()).toHaveLength(count));
  }

  function forwarderClosedAfter(): FrontForwarder {
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    return forwarder;
  }

  it('每條活著的各送一次 POST flush；不 ensure、不 release，監督行程那邊一框都沒多', async () => {
    const a = await conversation((_request, response) => response.writeHead(204).end());
    const b = await conversation((_request, response) => response.writeHead(204).end());
    const { client, requests } = supervisorWithLive([
      ['t-a', a.socket],
      ['t-b', b.socket],
    ]);
    await liveTable(client, 2);
    const warnings: string[] = [];
    await flushLiveThreadsOverSocket(client, forwarderClosedAfter(), (message) =>
      warnings.push(message),
    )();

    expect(a.seen.map((request) => [request.method, request.url])).toEqual([
      ['POST', '/internal/threads/t-a/flush'],
    ]);
    expect(b.seen.map((request) => [request.method, request.url])).toEqual([
      ['POST', '/internal/threads/t-b/flush'],
    ]);
    // 不帶身分標頭：對話行程那一側的內部路由只給擁有者。
    expect(a.seen[0]?.headers[PRINCIPAL_HEADER]).toBeUndefined();
    expect(requests).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('沒有活著的：一個請求都不送', async () => {
    const { client } = supervisorWithLive([]);
    const forward = vi.fn();
    await flushLiveThreadsOverSocket(client, { forward }, () => undefined)();
    expect(forward).not.toHaveBeenCalled();
  });

  it('回 500 與行程剛好走了（socket 不在）：照樣回來，記一行點名兩條', async () => {
    const failing = await conversation((_request, response) => response.writeHead(500).end());
    const ok = await conversation((_request, response) => response.writeHead(204).end());
    const { client } = supervisorWithLive([
      ['t-500', failing.socket],
      ['t-gone', join(tmpdir(), 'nexus-front-wire-no-such.sock')],
      ['t-ok', ok.socket],
    ]);
    await liveTable(client, 3);
    const warnings: string[] = [];
    await flushLiveThreadsOverSocket(client, forwarderClosedAfter(), (message) =>
      warnings.push(message),
    )();

    expect(ok.seen).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('2 條對話行程排空失敗，照舊冷讀');
    expect(warnings[0]).toContain('t-500（回 500）');
    expect(warnings[0]).toContain('t-gone（');
    expect(warnings[0]).not.toContain('t-ok');
  });

  it('對話行程一直不回：到逾時就不等，記一行', async () => {
    const stuck = await conversation(() => undefined);
    const { client } = supervisorWithLive([['t-stuck', stuck.socket]]);
    await liveTable(client, 1);
    const warnings: string[] = [];
    const began = performance.now();
    await flushLiveThreadsOverSocket(
      client,
      forwarderClosedAfter(),
      (message) => warnings.push(message),
      50,
    )();

    expect(performance.now() - began).toBeLessThan(5_000);
    expect(stuck.seen).toHaveLength(1);
    expect(warnings).toEqual([
      expect.stringContaining('1 條對話行程排空失敗，照舊冷讀：t-stuck（'),
    ]);
  });

  it('搜尋自己中止：馬上回來，不記（中止由搜尋回）', async () => {
    const stuck = await conversation(() => undefined);
    const { client } = supervisorWithLive([['t-stuck', stuck.socket]]);
    await liveTable(client, 1);
    const warnings: string[] = [];
    const controller = new AbortController();
    const flushing = flushLiveThreadsOverSocket(
      client,
      forwarderClosedAfter(),
      (message) => warnings.push(message),
      60_000,
    )(controller.signal);
    await vi.waitFor(() => expect(stuck.seen).toHaveLength(1));
    controller.abort(new Error('客戶端斷線'));
    await flushing;
    expect(warnings).toEqual([]);
  });
});

describe('createFrontWireHandler 的核准', () => {
  async function setup(recordApprovals = true, reply = '{}') {
    const bodies: string[] = [];
    const upstream = await conversation((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        bodies.push(body);
        response.end(reply);
      });
    });
    const input = new PassThrough();
    const output = new PassThrough();
    let pending = Buffer.alloc(0);
    const requests: FrontRequest['type'][] = [];
    const approvals: Extract<FrontRequest, { type: 'approve' }>[] = [];
    const emit = (event: FrontEvent) => input.write(frame(encodeFrontEvent(event)));
    output.on('data', (chunk: Buffer) => {
      const taken = takeFrames(Buffer.concat([pending, chunk]));
      pending = Buffer.from(taken.rest);
      for (const payload of taken.frames) {
        const request = decodeFrontRequest(payload);
        requests.push(request.type);
        if (request.type === 'ensure') {
          emit({ type: 'up', threadId: request.threadId, socket: upstream.socket });
        }
        if (request.type === 'approve') approvals.push(request);
      }
    });
    const supervisor = new SupervisorClient({ input, output });
    input.write(HELLO);
    const forwarder = new FrontForwarder();
    cleanups.push(() => {
      input.end();
      return forwarder.close();
    });
    const handler = createFrontWireHandler({
      downlinks: noHold(),
      local: {
        admit: () => undefined,
        commandRefusal: async () => undefined,
      } as unknown as IdleSweepingWireHandler,
      supervisor,
      forwarder,
      recordApprovals,
      auth: { authenticate: () => OWNER_PRINCIPAL },
    });
    const post = (path: string, body: string, signal?: AbortSignal) => {
      const request = new Request(`http://nexus.test/threads/t1/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        ...(signal && { signal }),
      });
      return { body, response: handler.handle(request) };
    };
    const send = (method: string, params: unknown, signal?: AbortSignal) =>
      post(`commands/${method}`, JSON.stringify({ id: 7, method, params }), signal);
    return { bodies, upstream, approvals, requests, emit, post, send };
  }

  const approve = { interrupt_id: 'i-1', response: { decisions: [{ type: 'approve' }] } };

  it('回答是核准：拿到回條才轉送，本文原樣', async () => {
    const h = await setup();
    const sent = h.send('input.respond', approve);
    await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
    expect(h.approvals[0]).toMatchObject({ threadId: 't1', interruptId: 'i-1' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.upstream.seen).toHaveLength(0);
    h.emit({ type: 'approved', request: h.approvals[0]!.request, receipt: { kind: 'approval' } });
    expect((await sent.response).status).toBe(200);
    expect(h.bodies).toEqual([sent.body]);
  });

  it('拿不到回條：回可重試的錯，不轉送', async () => {
    const h = await setup();
    const sent = h.send('input.respond', approve);
    await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
    h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
    expect(await (await sent.response).json()).toMatchObject({ id: 7, error: 'unknown_error' });
    expect(h.upstream.seen).toHaveLength(0);
  });

  it('等回條時請求中止：照中止的原因丟出去，不回錯誤本文、不轉送', async () => {
    const h = await setup();
    const controller = new AbortController();
    const sent = h.send('input.respond', approve, controller.signal);
    await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
    const rejected = expect(sent.response).rejects.toThrow('client gone');
    controller.abort(new Error('client gone'));
    await rejected;
    expect(h.upstream.seen).toHaveLength(0);
  });

  it.each([
    ['本文解不開', 'commands/input.respond', '{"id":7,'],
    ['本文是 null', 'commands/input.respond', 'null'],
    ['不是指令路由', 'history', JSON.stringify({ params: approve })],
  ])('%s：原樣轉送，不送核准', async (_name, path, body) => {
    const h = await setup();
    const sent = h.post(path, body);
    expect((await sent.response).status).toBe(200);
    expect(h.approvals).toEqual([]);
    expect(h.bodies).toEqual([body]);
  });

  it('沒開 recordApprovals：核准也直接轉送，不送', async () => {
    const h = await setup(false);
    const sent = h.send('input.respond', approve);
    expect((await sent.response).status).toBe(200);
    expect(h.approvals).toEqual([]);
    expect(h.bodies).toEqual([sent.body]);
  });

  it.each([
    ['拒絕', 'input.respond', { ...approve, response: { decisions: [{ type: 'reject' }] } }],
    [
      '第一個決定不是核准',
      'input.respond',
      { ...approve, response: { decisions: [{ type: 'reject' }, { type: 'approve' }] } },
    ],
    ['反問的回答', 'input.respond', { interrupt_id: 'i-1', response: { action: 'accept' } }],
    ['批次形', 'input.respond', { ...approve, responses: [] }],
    ['沒有 interrupt_id', 'input.respond', { response: approve.response }],
    ['沒有 response', 'input.respond', { interrupt_id: 'i-1' }],
    ['interrupt_id 是數字', 'input.respond', { ...approve, interrupt_id: 5 }],
    ['別的指令', 'run.start', approve],
    ['別的指令帶著結果不明的回答', 'run.start', { response: { kind: 'unknown_outcome' } }],
  ])('%s：直接轉送，不送核准', async (_name, method, params) => {
    const h = await setup();
    const sent = h.send(method, params);
    expect((await sent.response).status).toBe(200);
    expect(h.approvals).toEqual([]);
    expect(h.bodies).toEqual([sent.body]);
  });

  describe('「結果不明」的回答', () => {
    const QUESTION = '00112233445566778899aabbccddeeff';
    const answers = [
      { log: 'a', seq: 3, choice: 'redo' },
      { log: 'b', seq: 0, choice: 'stop' },
    ];
    const response = { kind: 'unknown_outcome', question: QUESTION, answers };
    const params = { namespace: [], interrupt_id: 'i-1', response };
    const GONE = JSON.stringify({ type: 'error', id: 7, error: 'no_such_interrupt', message: '' });
    const ACCEPTED = JSON.stringify({ type: 'success', id: 7, result: {} });

    const receipt = (result: UnknownOutcomeResult, question = QUESTION) =>
      ({ kind: 'unknown-outcome', question, result }) as const;

    /** 送一份、等監督行程收到、回這張回條；回客戶端拿到的本文。 */
    async function answered(
      h: Awaited<ReturnType<typeof setup>>,
      result: Receipt,
    ): Promise<{ readonly sent: string; readonly got: unknown }> {
      const sent = h.send('input.respond', params);
      await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
      h.emit({ type: 'approved', request: h.approvals[0]!.request, receipt: result });
      return { sent: sent.body, got: await (await sent.response).json() };
    }

    it('recorded：拿到回條才轉送，本文原樣；對話行程的回應原樣回去', async () => {
      const h = await setup(true, GONE);
      const sent = h.send('input.respond', params);
      await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
      expect(h.approvals[0]).toMatchObject({
        threadId: 't1',
        interruptId: 'i-1',
        answer: { kind: 'unknown-outcome', question: QUESTION, answers },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(h.upstream.seen).toHaveLength(0);
      h.emit({
        type: 'approved',
        request: h.approvals[0]!.request,
        receipt: receipt({ type: 'recorded' }),
      });
      expect(await (await sent.response).text()).toBe(GONE);
      expect(h.bodies).toEqual([sent.body]);
      expect(h.approvals).toHaveLength(1);
    });

    it('repeated：也轉；對話行程收下就原樣回去', async () => {
      const h = await setup(true, ACCEPTED);
      const { sent, got } = await answered(h, receipt({ type: 'repeated' }));
      expect(got).toEqual(JSON.parse(ACCEPTED));
      expect(h.bodies).toEqual([sent]);
    });

    it('repeated 而對話行程已經沒有那顆中斷：換成 interrupt_already_answered，帶這份選擇', async () => {
      const h = await setup(true, GONE);
      const { sent, got } = await answered(h, receipt({ type: 'repeated' }));
      expect(got).toMatchObject({
        type: 'error',
        id: 7,
        error: 'interrupt_already_answered',
        choices: ['redo', 'stop'],
      });
      expect(h.bodies).toEqual([sent]);
    });

    it('repeated 而對話行程回別的錯：原樣回去', async () => {
      const other = { type: 'error', id: 7, error: 'invalid_argument', message: 'x' };
      const h = await setup(true, JSON.stringify(other));
      expect((await answered(h, receipt({ type: 'repeated' }))).got).toEqual(other);
    });

    it('repeated 而對話行程回的不是 JSON：原樣回去', async () => {
      const h = await setup(true, 'oops');
      const sent = h.send('input.respond', params);
      await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
      h.emit({
        type: 'approved',
        request: h.approvals[0]!.request,
        receipt: receipt({ type: 'repeated' }),
      });
      expect(await (await sent.response).text()).toBe('oops');
    });

    it.each<[string, Receipt, object]>([
      [
        'answered',
        receipt({ type: 'answered', choices: ['done', 'done'] }),
        { error: 'interrupt_already_answered', choices: ['done', 'done'] },
      ],
      ['stale', receipt({ type: 'stale' }), { error: 'no_such_interrupt' }],
      ['none', { kind: 'none' }, { error: 'unknown_error' }],
    ])('%s：不轉送', async (_name, result, expected) => {
      const h = await setup();
      const { got } = await answered(h, result);
      expect(got).toMatchObject({ type: 'error', id: 7, ...expected });
      expect(h.upstream.seen).toHaveLength(0);
    });

    it('等回條時行程結束：回可重試的錯，不轉送', async () => {
      const h = await setup();
      const sent = h.send('input.respond', params);
      await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
      h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
      expect(await (await sent.response).json()).toMatchObject({ id: 7, error: 'unknown_error' });
      expect(h.upstream.seen).toHaveLength(0);
    });

    it('等回條時請求中止：照中止的原因丟出去，不轉送', async () => {
      const h = await setup();
      const controller = new AbortController();
      const sent = h.send('input.respond', params, controller.signal);
      await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
      const rejected = expect(sent.response).rejects.toThrow('client gone');
      controller.abort(new Error('client gone'));
      await rejected;
      expect(h.upstream.seen).toHaveLength(0);
    });

    it('沒開 recordApprovals：回 no_such_interrupt，監督行程與對話行程都沒收到', async () => {
      const h = await setup(false);
      const sent = h.send('input.respond', params);
      expect(await (await sent.response).json()).toMatchObject({
        id: 7,
        error: 'no_such_interrupt',
      });
      expect(h.requests).toEqual(['hello']);
      expect(h.upstream.seen).toHaveLength(0);
    });

    const change = (part: object) => ({
      ...params,
      response: { ...response, answers: [{ ...answers[0], ...part }] },
    });
    const body = (value: object) =>
      JSON.stringify({ id: 7, method: 'input.respond', params, ...value });
    it.each([
      ['seq 是負數', body({ params: change({ seq: -1 }) })],
      ['seq 是小數', body({ params: change({ seq: 0.5 }) })],
      ['seq 過大', body({ params: change({ seq: 2 ** 53 }) })],
      ['不認得的選項', body({ params: change({ choice: 'approve' }) })],
      ['空清單', body({ params: { ...params, response: { ...response, answers: [] } } })],
      ['多的鍵', body({ params: change({ callId: 'c' }) })],
      ['帶著批次形', body({ params: { ...params, responses: [] } })],
      ['interrupt_id 是數字', body({ params: { ...params, interrupt_id: 5 } })],
      ['只有 kind', body({ params: { response: { kind: 'unknown_outcome' } } })],
      ['超過一框', body({ params: change({ log: 'x'.repeat(MAX_FRAME) }) })],
      ['封包的 method 不合', body({ method: 'run.start' })],
      ['封包的 id 不是數字', body({ id: 'x' })],
    ])('%s：回 invalid_argument，監督行程與對話行程都沒收到', async (_name, text) => {
      const h = await setup();
      const sent = h.post('commands/input.respond', text);
      const { id } = JSON.parse(text) as { id: unknown };
      expect(await (await sent.response).json()).toMatchObject({
        type: 'error',
        id: id === 7 ? 7 : null,
        error: 'invalid_argument',
      });
      expect(h.requests).toEqual(['hello']);
      expect(h.upstream.seen).toHaveLength(0);
    });

    it.each([
      ['「結果不明」的回答', params],
      ['一般核准', approve],
      ['拒絕', { ...approve, response: { decisions: [{ type: 'reject' }] } }],
    ])('%s：本文只讀、只解析一次，轉出去的原樣', async (_name, sentParams) => {
      const h = await setup();
      const cloned = vi.spyOn(Request.prototype, 'clone');
      const parsed = vi.spyOn(JSON, 'parse');
      try {
        const sent = h.send('input.respond', sentParams);
        if (_name !== '拒絕') {
          await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
          const kind = h.approvals[0]!.answer.kind;
          h.emit({
            type: 'approved',
            request: h.approvals[0]!.request,
            receipt: kind === 'approval' ? { kind } : receipt({ type: 'recorded' }),
          });
        }
        expect((await sent.response).status).toBe(200);
        expect(cloned).toHaveBeenCalledTimes(1);
        expect(parsed.mock.calls.filter(([text]) => text === sent.body)).toHaveLength(1);
        expect(h.bodies).toEqual([sent.body]);
      } finally {
        cloned.mockRestore();
        parsed.mockRestore();
      }
    });

    it.each([
      ['「結果不明」的回答', params],
      ['一般核准', approve],
    ])('%s：讀完交回的東西裡沒有本文與解析結果', async (_name, sentParams) => {
      const text = JSON.stringify({ id: 7, method: 'input.respond', params: sentParams });
      const request = new Request('http://nexus.test/', { method: 'POST', body: text });
      const spy = vi.spyOn(JSON, 'parse');
      const facts = await readCommand(
        request,
        { kind: 'command', threadId: 't1', method: 'input.respond' },
        true,
      );
      const parsed: unknown = spy.mock.results[0]?.value;
      spy.mockRestore();
      const within = (value: unknown): unknown[] =>
        typeof value === 'object' && value !== null
          ? [value, ...Object.values(value).flatMap(within)]
          : [value];
      const body = new Set(within(parsed).filter((value) => typeof value === 'object'));
      expect(body.size).toBeGreaterThan(2);
      expect(Object.keys(facts).sort()).toEqual(['approved', 'id', 'reply']);
      expect(within(facts).filter((value) => body.has(value as object) || value === text)).toEqual(
        [],
      );
      expect(facts).toMatchObject(
        sentParams === approve
          ? { id: 7, approved: 'i-1' }
          : { id: 7, reply: { interruptId: 'i-1', answer: { question: QUESTION, answers } } },
      );
    });

    it('本文解不開、或不是指令：id 是 null，其餘沒有', async () => {
      const post = (body: string) => new Request('http://nexus.test/', { method: 'POST', body });
      const command = { kind: 'command', threadId: 't1', method: 'input.respond' } as const;
      expect(await readCommand(post('{"id":7,'), command, true)).toEqual({ id: null });
      const text = JSON.stringify({ id: 7, method: 'input.respond', params: approve });
      expect(await readCommand(post(text), { kind: 'history', threadId: 't1' }, true)).toEqual({
        id: null,
      });
    });

    it.each([
      ['「結果不明」的回答', params],
      ['一般核准', approve],
    ])('%s：等回條的時候，解析結果已經收得掉', async (_name, sentParams) => {
      const h = await setup();
      setFlagsFromString('--expose-gc');
      const gc = runInNewContext('gc') as () => void;
      const real = JSON.parse.bind(JSON);
      let parsed: WeakRef<object> | undefined;
      JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
        const value: unknown = real(text, reviver);
        if (text.includes('input.respond')) parsed = new WeakRef(value as object);
        return value;
      }) as typeof JSON.parse;
      try {
        const sent = h.send('input.respond', sentParams);
        await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
        expect(parsed).toBeDefined();
        await vi.waitFor(() => {
          gc();
          expect(parsed?.deref()).toBeUndefined();
        });
        h.emit({ type: 'down', threadId: 't1', cause: 'crash' });
        expect(await (await sent.response).json()).toMatchObject({ error: 'unknown_error' });
      } finally {
        JSON.parse = real;
      }
    });

    /** 送一份只差 `answers` 的，回：客戶端拿到的錯誤碼、有沒有走到逐筆驗、送到監督行程的筆數。 */
    async function flood(list: readonly unknown[], pad = '') {
      const h = await setup();
      const parsed = vi.mocked(parseUnknownOutcomeParams);
      parsed.mockClear();
      const text = body({ params: { ...params, response: { ...response, answers: list } } });
      const sent = h.post('commands/input.respond', `${pad}${text}`);
      void vi
        .waitFor(() => expect(h.approvals).toHaveLength(1))
        .then(() =>
          h.emit({
            type: 'approved',
            request: h.approvals[0]!.request,
            receipt: receipt({ type: 'stale' }),
          }),
        )
        .catch(() => undefined);
      const { error } = (await (await sent.response).json()) as { error: string };
      const [approval] = h.approvals;
      const count =
        approval?.answer.kind === 'unknown-outcome' ? approval.answer.answers.length : undefined;
      return { error, parsed: parsed.mock.calls.length, count, requests: h.requests };
    }

    const shortest = { log: '', seq: 0, choice: 'stop' };
    /** 一框扣掉種類、編號、三段長度前綴與內容、回答種類、筆數，每筆 13 位元組。 */
    const MOST = Math.floor((MAX_FRAME - (1 + 4 + 6 + 7 + 1 + 36 + 4)) / 13);

    it('筆數剛好裝滿一框的照收；多一筆在逐筆驗之前就擋，沒送到監督行程', async () => {
      const full = await flood(Array.from({ length: MOST }, () => shortest));
      expect(full).toMatchObject({ error: 'no_such_interrupt', parsed: 1, count: MOST });
      const over = await flood(Array.from({ length: MOST + 1 }, () => shortest));
      expect(over).toEqual({
        error: 'invalid_argument',
        parsed: 0,
        count: undefined,
        requests: ['hello'],
      });
    });

    it('一百萬筆壞的、本文大到不可能裝進一框的：都不逐筆驗，沒送到監督行程', async () => {
      const refused = {
        error: 'invalid_argument',
        parsed: 0,
        count: undefined,
        requests: ['hello'],
      };
      expect(await flood(Array.from({ length: 1_000_000 }, () => 0))).toEqual(refused);
      expect(await flood([shortest], ' '.repeat(6 * MAX_FRAME))).toEqual(refused);
    });

    it('每個字元都寫成跳脫、剛好一框的 log 照收', async () => {
      const room = MAX_FRAME - (1 + 4 + 6 + 7 + 1 + 36 + 4) - 13;
      expect(await flood([{ ...shortest, log: '\u0001'.repeat(room) }])).toMatchObject({
        error: 'no_such_interrupt',
        count: 1,
      });
    });

    it('剛好一框的照送', async () => {
      const h = await setup();
      const size = (log: string) =>
        encodeFrontRequest({
          type: 'approve',
          request: 1,
          threadId: 't1',
          interruptId: 'i-1',
          answer: {
            kind: 'unknown-outcome',
            question: QUESTION,
            answers: [{ log, seq: 3, choice: 'redo' }],
          },
        }).length;
      const fits = 'x'.repeat(MAX_FRAME - size(''));
      const over = h.send('input.respond', change({ log: `${fits}x` }));
      expect(await (await over.response).json()).toMatchObject({ error: 'invalid_argument' });
      const sent = h.send('input.respond', change({ log: fits }));
      await vi.waitFor(() => expect(h.approvals).toHaveLength(1));
      h.emit({
        type: 'approved',
        request: h.approvals[0]!.request,
        receipt: receipt({ type: 'stale' }),
      });
      expect(await (await sent.response).json()).toMatchObject({ error: 'no_such_interrupt' });
    });
  });
});

describe('「結果不明」的回答只收自己的對話', () => {
  const QUESTION = '00112233445566778899aabbccddeeff';
  const OWNED = {
    alice: {
      profile: 'embed',
      owner: { userId: 'u-alice', embedder: 'crm', loginSessionSha256: 'b'.repeat(64) },
    },
    bob: {
      profile: 'embed',
      owner: { userId: 'u-bob', embedder: 'crm', loginSessionSha256: 'c'.repeat(64) },
    },
    page: { profile: 'full', owner: { kind: 'account', userId: 'acc-a' } },
    nobody: null,
  };
  const ACCOUNT: AccountPrincipal = {
    kind: 'account',
    accountId: 'acc-a',
    role: 'user',
    loginId: 'l-a',
  };
  const outcome = (result: UnknownOutcomeResult): Receipt => ({
    kind: 'unknown-outcome',
    question: QUESTION,
    result,
  });

  /** 還沒落盤的對話：本地那支是真的，冷讀什麼都沒有，擁有者只有對話行程知道。 */
  async function ask(options: {
    readonly owned: keyof typeof OWNED | 'broken';
    readonly reply?: Receipt;
    readonly principal?: WirePrincipal;
    readonly choice?: string;
    readonly recordApprovals?: boolean;
  }) {
    const { owned, principal = ALICE } = options;
    const forwarded: string[] = [];
    const upstream = await conversation((request, response) => {
      if (request.url === '/internal/threads/t1/access') {
        if (owned === 'broken') response.writeHead(500);
        response.end(owned === 'broken' ? '' : JSON.stringify({ access: OWNED[owned] }));
        return;
      }
      forwarded.push(request.url ?? '');
      response.end('{"type":"success","id":7,"result":{}}');
    });
    const input = new PassThrough();
    const output = new PassThrough();
    let pending = Buffer.alloc(0);
    let asked = 0;
    const emit = (event: FrontEvent) => input.write(frame(encodeFrontEvent(event)));
    output.on('data', (chunk: Buffer) => {
      const taken = takeFrames(Buffer.concat([pending, chunk]));
      pending = Buffer.from(taken.rest);
      for (const payload of taken.frames) {
        const request = decodeFrontRequest(payload);
        if (request.type !== 'approve') continue;
        asked++;
        emit({
          type: 'approved',
          request: request.request,
          receipt: options.reply ?? outcome({ type: 'stale' }),
        });
      }
    });
    const supervisor = new SupervisorClient({ input, output });
    input.write(HELLO);
    emit({ type: 'up', threadId: 't1', socket: upstream.socket });
    await vi.waitFor(() => expect(supervisor.socketOf('t1')).toBe(upstream.socket));
    vi.spyOn(supervisor, 'ensure').mockResolvedValue({ type: 'up', socket: upstream.socket });
    const forwarder = new FrontForwarder();
    cleanups.push(() => {
      input.end();
      return forwarder.close();
    });
    const access: AccessRecord[] = [];
    const auth = { authenticate: () => principal };
    const embedStreams = {
      recheck: (): EmbedCookieVerdict => ({ ok: true, principal: ALICE }),
      audit: () => ({
        recordStream: async () => {},
        recordAccess: async (record: AccessRecord) => {
          access.push(record);
        },
      }),
    };
    const local = createWireHandler({
      auth,
      createAgent: async () => {
        throw new Error('前台不建 agent');
      },
      storedAccess: async () => undefined,
      threadAccessElsewhere: threadAccessOverSocket(supervisor, forwarder),
      embedStreams,
    });
    cleanups.push(() => local.close());
    // 對話在前台的第一道之後才建起來：那一道問不到擁有者。
    if (principal.kind === 'account') local.accountRefusal = async () => undefined;
    const handler = createFrontWireHandler({
      downlinks: noHold(),
      local,
      supervisor,
      forwarder,
      auth,
      embedStreams,
      recordApprovals: options.recordApprovals ?? true,
    });
    const prefix = principal.kind === 'embed' ? '/embed' : '';
    const params = {
      namespace: [],
      interrupt_id: 'i-1',
      response: {
        kind: 'unknown_outcome',
        question: QUESTION,
        answers: [{ log: 'a', seq: 3, choice: options.choice ?? 'redo' }],
      },
    };
    const response = await handler.handle(
      loopbackRequest(`http://localhost${prefix}/threads/t1/commands/input.respond`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 7, method: 'input.respond', params }),
      }),
    );
    const got = (await response.json()) as { type: string; id: number; error?: string };
    return { got, asked, forwarded: forwarded.length, access };
  }

  const receipts: readonly (readonly [string, Receipt, string | undefined, number])[] = [
    ['recorded', outcome({ type: 'recorded' }), undefined, 1],
    ['repeated', outcome({ type: 'repeated' }), undefined, 1],
    ['answered', outcome({ type: 'answered', choices: ['stop'] }), 'interrupt_already_answered', 0],
    ['stale', outcome({ type: 'stale' }), 'no_such_interrupt', 0],
    ['none', { kind: 'none' }, 'unknown_error', 0],
  ];

  it.each(receipts)('自己的，回條是 %s：照回條處理，不記稽核', async (_name, reply, error, n) => {
    for (const principal of [ALICE, ACCOUNT]) {
      const owned = principal.kind === 'embed' ? 'alice' : 'page';
      const seen = await ask({ owned, reply, principal });
      expect(seen.got.error).toBe(error);
      expect(seen).toMatchObject({ asked: 1, forwarded: n, access: [] });
    }
  });

  it.each(receipts)(
    '嵌入版別人的，回條會是 %s：都回 thread_not_owned、記一筆稽核，不問組合行程也不轉',
    async (_name, reply) => {
      const seen = await ask({ owned: 'bob', reply });
      expect(seen.got).toMatchObject({ type: 'error', id: 7, error: THREAD_NOT_OWNED });
      expect(seen).toMatchObject({ asked: 0, forwarded: 0 });
      expect(seen.access).toEqual([
        expect.objectContaining({
          outcome: 'refused',
          subject: 'alice',
          threadId: 't1',
          route: 'command',
          reason: 'thread_not_owned',
        }),
      ]);
    },
  );

  it('嵌入版打獨立頁面的對話：thread_not_embedded，記一筆稽核', async () => {
    const seen = await ask({ owned: 'page' });
    expect(seen.got).toMatchObject({ id: 7, error: 'thread_not_embedded' });
    expect(seen.access).toEqual([expect.objectContaining({ reason: 'not_embedded' })]);
    expect(seen.asked).toBe(0);
  });

  it('帳號打別人的對話：thread_not_owned，不問組合行程', async () => {
    const principal = { ...ACCOUNT, accountId: 'acc-b' };
    const seen = await ask({ owned: 'page', principal });
    expect(seen.got).toMatchObject({ id: 7, error: THREAD_NOT_OWNED });
    expect(seen).toMatchObject({ asked: 0, forwarded: 0, access: [] });
  });

  it.each([
    ['形狀不對', { choice: 'approve' }, 'invalid_argument'],
    ['沒開 recordApprovals', { recordApprovals: false }, 'no_such_interrupt'],
  ])('%s：別人的先回 thread_not_owned 並記稽核，自己的才講原因', async (_name, how, error) => {
    const theirs = await ask({ owned: 'bob', ...how });
    expect(theirs.got).toMatchObject({ id: 7, error: THREAD_NOT_OWNED });
    expect(theirs.access).toHaveLength(1);
    const mine = await ask({ owned: 'alice', ...how });
    expect(mine.got).toMatchObject({ id: 7, error });
    expect(mine.access).toEqual([]);
  });

  it('哪裡都還沒有的對話照問；擁有者讀不了就不問，回錯', async () => {
    const fresh = await ask({ owned: 'nobody' });
    expect(fresh.got.error).toBe('no_such_interrupt');
    expect(fresh.asked).toBe(1);
    const broken = await ask({ owned: 'broken' });
    expect(broken.got).toMatchObject({ type: 'error', id: 7 });
    expect(broken.got.error).not.toBe('no_such_interrupt');
    expect(broken).toMatchObject({ asked: 0, forwarded: 0 });
  });

  it('獨立頁面的主機擁有者哪一條都打得開，不查擁有者', async () => {
    const seen = await ask({ owned: 'broken', principal: OWNER_PRINCIPAL });
    expect(seen.got.error).toBe('no_such_interrupt');
    expect(seen.asked).toBe(1);
  });
});

describe('createFrontWireHandler 的帳號隔離（#3755）', () => {
  const BOB = { kind: 'account', accountId: 'acc-b', role: 'user', loginId: 'l-b' } as const;

  function accountFront(socket: string, ensured: string[], refuse: (path: string) => boolean) {
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    const local = {
      admit: () => undefined,
      embedRefusal: async () => undefined,
      accountRefusal: async (pathname: string) =>
        refuse(pathname) ? new Response('thread_not_owned', { status: 200 }) : undefined,
      handle: async () => new Response('local', { status: 418 }),
      close: async () => {},
      stopAdmission: () => {},
    } as unknown as IdleSweepingWireHandler;
    return createFrontWireHandler({
      downlinks: noHold(),
      local,
      supervisor: supervisorAnswering(socket, ensured),
      forwarder,
      auth: { authenticate: () => BOB },
      newThreadId: () => 'child-1',
    });
  }

  it('被拒的 thread 在 ensure 之前就回：不起對話行程、不轉送、分叉也不碰來源', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
    const ensured: string[] = [];
    const handler = accountFront(upstream.socket, ensured, (path) => path.includes('/ta'));
    for (const [path, body] of [
      ['/threads/ta/history', undefined],
      ['/threads/ta/commands/run.start', '{"id":1,"method":"run.start","params":{}}'],
      [
        '/threads/ta/commands/thread.fork',
        '{"id":2,"method":"thread.fork","params":{"messageId":"m"}}',
      ],
    ] as const) {
      const response = await handler.handle(
        new Request(`http://nexus.test${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json' },
          ...(body !== undefined && { body }),
        }),
      );
      expect(await response.text()).toBe('thread_not_owned');
    }
    expect(ensured).toEqual([]);
    expect(upstream.seen).toEqual([]);
  });

  it('自己的 thread 照轉；分叉把分叉的帳號放進 fork-adopt，子 thread 歸分叉的人', async () => {
    const bodies: string[] = [];
    const upstream = await conversation((request, response) => {
      let text = '';
      request.on('data', (chunk: Buffer) => (text += chunk.toString()));
      request.on('end', () => {
        bodies.push(`${request.url ?? ''} ${text}`);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          request.url?.endsWith('fork-seed') === true
            ? JSON.stringify({ fork: { sourceHeader: { id: 'tb' }, seed: [] } })
            : JSON.stringify({ type: 'success', id: 2, result: { ok: true } }),
        );
      });
    });
    const ensured: string[] = [];
    const handler = accountFront(upstream.socket, ensured, () => false);
    await handler.handle(
      new Request('http://nexus.test/threads/tb/commands/thread.fork', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"id":2,"method":"thread.fork","params":{"messageId":"m"}}',
      }),
    );
    const adopt = bodies.find((entry) => entry.includes('fork-adopt'));
    expect(adopt).toContain('"accountId":"acc-b"');
    expect(ensured).toEqual(['tb', 'child-1']);
  });

  it('header 還沒落盤的 thread：前台的釘選、封存照對話行程記的擁有者擋，擁有者自己照樣釘得了（#3790）', async () => {
    const ALICE_ACCOUNT: AccountPrincipal = {
      kind: 'account',
      accountId: 'acc-a',
      role: 'user',
      loginId: 'l-a',
    };
    const ADMIN: AccountPrincipal = {
      kind: 'account',
      accountId: 'acc-admin',
      role: 'developer-admin',
      loginId: 'l-admin',
    };
    const upstream = await conversation((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        request.url === '/internal/threads/fresh/access'
          ? JSON.stringify({
              access: { profile: 'full', owner: { kind: 'account', userId: 'acc-a' } },
            })
          : JSON.stringify({ activity: [] }),
      );
    });
    const { client } = supervisorWithLive([['fresh', upstream.socket]]);
    await vi.waitFor(() => expect(client.socketOf('fresh')).toBe(upstream.socket));
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    const dir = await mkdtemp(join(tmpdir(), 'front-org-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const org = await ThreadOrganization.open(dir);
    let who: WirePrincipal = BOB;
    const auth = { authenticate: () => who };
    const headerLandsBetweenGateAndKnown = {
      storedAccess: async () => undefined,
      storedThreadKnown: async () => true,
    };
    const local = createWireHandler({
      auth,
      createAgent: async () => {
        throw new Error('前台不建 agent');
      },
      ...headerLandsBetweenGateAndKnown,
      threadOrganization: org,
      threadAccessElsewhere: threadAccessOverSocket(client, forwarder),
    });
    const handler = createFrontWireHandler({
      downlinks: noHold(),
      local,
      supervisor: client,
      forwarder,
      auth,
    });
    cleanups.push(() => handler.close());
    const run = async (method: string) =>
      (
        await handler.handle(
          loopbackRequest(`http://nexus.test/threads/fresh/commands/${method}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 1, method, params: {} }),
          }),
        )
      ).json();

    for (const principal of [BOB, ADMIN]) {
      who = principal;
      expect(await run('thread.pin')).toMatchObject({ type: 'error', error: THREAD_NOT_OWNED });
      expect(await run('thread.archive')).toMatchObject({
        type: 'error',
        error: THREAD_NOT_OWNED,
      });
    }
    expect(org.pinnedThreadIds).toEqual([]);
    expect(org.archivedThreadIds).toEqual([]);
    who = ALICE_ACCOUNT;
    expect(await run('thread.pin')).toMatchObject({ type: 'success' });
    expect(org.pinnedThreadIds).toEqual(['fresh']);
  });

  it('threadAccessOverSocket：照對話行程回的解；null 與沒有行程回 undefined，認不得的拋', async () => {
    const answers: Record<string, string> = {
      '/internal/threads/mine/access': JSON.stringify({
        access: { profile: 'full', owner: { kind: 'account', userId: 'acc-a' } },
      }),
      '/internal/threads/blank/access': JSON.stringify({ access: null }),
      '/internal/threads/odd/access': JSON.stringify({ access: { profile: 'full', owner: 3 } }),
    };
    const upstream = await conversation((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(answers[request.url ?? ''] ?? '{}');
    });
    const { client } = supervisorWithLive([
      ['mine', upstream.socket],
      ['blank', upstream.socket],
      ['odd', upstream.socket],
    ]);
    await vi.waitFor(() => expect(client.liveThreads()).toHaveLength(3));
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    const access = threadAccessOverSocket(client, forwarder);
    expect(await access('mine')).toEqual({
      profile: 'full',
      owner: { kind: 'account', userId: 'acc-a' },
    });
    expect(await access('blank')).toBeUndefined();
    expect(await access('nobody')).toBeUndefined();
    await expect(access('odd')).rejects.toThrow('access 認不得');
    expect(upstream.seen.map((request) => [request.method, request.url])).toEqual([
      ['GET', '/internal/threads/mine/access'],
      ['GET', '/internal/threads/blank/access'],
      ['GET', '/internal/threads/odd/access'],
    ]);
  });
});

describe('前台把每輪標籤的更正與補貼交給對話行程（#3950、#4657）', () => {
  const ORDER = { turnSeqs: [3, 8], addedVersion: 2 };
  const IGNORE = () => undefined;
  const open = () => new AbortController().signal;

  const INPUT = {
    turnSeq: 3,
    topic: 'policy',
    status: 'answered' as const,
    topicsVersion: 1,
    by: 'dev',
  };

  async function bodyOf(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  }

  it('更正以 run、補貼以 read-only 開那條 thread 的行程，本文原樣 POST 到內部路由，回答讀回', async () => {
    const bodies: unknown[] = [];
    const upstream = await conversation((request, response) => {
      void bodyOf(request).then((body) => {
        bodies.push(body);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          request.url === internalThreadPath('t1', 'label-correct')
            ? JSON.stringify({
                ok: true,
                label: { turnSeq: 3, topic: 'policy', status: 'answered', topicsVersion: 1 },
              })
            : '{"turnSeq":3,"outcome":"labeled"}\n{"turnSeq":8,"outcome":"skipped"}\n{"ok":true}\n',
        );
      });
    });
    const ensured: string[] = [];
    const { handler, modes } = front(
      upstream.socket,
      () => ({ ok: false, reason: 'expired' }) as never,
      ensured,
    );
    expect(await handler.turnLabels.correct('t1', INPUT)).toEqual({
      ok: true,
      label: { turnSeq: 3, topic: 'policy', status: 'answered', topicsVersion: 1 },
    });
    const turns: unknown[] = [];
    expect(
      await handler.turnLabels.backfill('t1', ORDER, (...turn) => void turns.push(turn), open()),
    ).toEqual({ ok: true });
    expect(turns).toEqual([
      [3, 'labeled'],
      [8, 'skipped'],
    ]);
    expect(upstream.seen.map((request) => [request.method, request.url])).toEqual([
      ['POST', internalThreadPath('t1', 'label-correct')],
      ['POST', internalThreadPath('t1', 'label-backfill')],
    ]);
    expect(bodies).toEqual([INPUT, ORDER]);
    expect(ensured).toEqual(['t1', 't1']);
    expect(modes).toEqual(['run', 'read-only']);
  });

  it('補貼做完放掉自己開的行程；本來就開著的、更正開的、有人正在看的不放', async () => {
    let endStream = (): void => undefined;
    let answerFill: (() => void) | undefined;
    const upstream = await conversation((request, response) => {
      if (request.url?.endsWith('/stream') === true) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(': hi\n\n');
        endStream = () => response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      const answer = () => response.end('{"ok":true}\n');
      if (request.url === internalThreadPath('seen', 'label-backfill')) answerFill = answer;
      else answer();
    });
    const { handler, released } = front(upstream.socket, () => ({ ok: true, principal: ALICE }));
    const fill = (threadId: string) => handler.turnLabels.backfill(threadId, ORDER, IGNORE, open());
    await fill('own');
    await vi.waitFor(() => expect(released).toEqual(['own']));
    // 上一次開的還沒收完就又來一次：還是自己開的，再放一次。
    await fill('own');
    await vi.waitFor(() => expect(released).toEqual(['own', 'own']));
    await handler.turnLabels.correct('fixed', INPUT);
    await fill('fixed');
    const watching = handler.turnLabels.backfill('seen', ORDER, IGNORE, open());
    const stream = await handler.handle(
      new Request('http://nexus.test/embed/threads/seen/stream', {
        headers: { cookie: 'nexus_embed=x' },
      }),
    );
    expect(stream.status).toBe(200);
    await vi.waitFor(() => expect(answerFill).toBeDefined());
    answerFill!();
    await watching;
    await fill('last');
    await vi.waitFor(() => expect(released).toContain('last'));
    expect(released).toEqual(['own', 'own', 'last']);
    endStream();
    await stream.text().catch(() => undefined);
    await vi.waitFor(() => expect(released).toEqual(['own', 'own', 'last', 'seen']));
  });

  it('回的不是 2xx 時，本文看起來像成功也不算', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          ok: true,
          label: { turnSeq: 3, topic: 'policy', status: 'answered', topicsVersion: 1 },
        }),
      );
    });
    const { handler } = front(upstream.socket, () => ({ ok: false, reason: 'expired' }) as never);
    expect(await handler.turnLabels.correct('t1', INPUT)).toEqual({
      ok: false,
      error: 'unavailable',
    });
  });

  it('更正有 60 秒的時限，補標不設', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false, error: 'turn_not_found' }));
    });
    const { handler } = front(upstream.socket, () => ({ ok: false, reason: 'expired' }) as never);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await handler.turnLabels.backfill('t1', ORDER, IGNORE, open());
      expect(timeout).not.toHaveBeenCalled();
      await handler.turnLabels.correct('t1', INPUT);
      expect(timeout.mock.calls).toEqual([[60_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it('補標交過去之後中止（serve 收尾停交件匣）：不等對話行程補完，回 unavailable', async () => {
    const upstream = await conversation(() => {
      // 對話行程一直不回：補標還在做。
    });
    const { handler } = front(upstream.socket, () => ({ ok: false, reason: 'expired' }) as never);
    const stopping = new AbortController();
    const pending = handler.turnLabels.backfill('t1', ORDER, IGNORE, stopping.signal);
    const end = Date.now() + 5000;
    while (upstream.seen.length === 0 && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(upstream.seen).toHaveLength(1);
    stopping.abort();
    expect(await pending).toEqual({ ok: false, error: 'unavailable' });
  }, 10_000);

  it('對話行程回錯誤碼或讀不懂的本文：一律 unavailable，不拋', async () => {
    let reply: 'error' | 'garbage' = 'error';
    const upstream = await conversation((_request, response) => {
      if (reply === 'error') {
        response.writeHead(500);
        response.end('boom');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('不是 JSON');
    });
    const { handler } = front(upstream.socket, () => ({ ok: false, reason: 'expired' }) as never);
    expect(await handler.turnLabels.correct('t1', INPUT)).toEqual({
      ok: false,
      error: 'unavailable',
    });
    reply = 'garbage';
    expect(await handler.turnLabels.backfill('t1', ORDER, IGNORE, open())).toEqual({
      ok: false,
      error: 'unavailable',
    });
  });
});

describe('createFrontWireHandler 的會話日誌下載與原始事件（#3946）', () => {
  const BUYER: AccountPrincipal = {
    kind: 'account',
    accountId: 'buyer',
    role: 'buyer-admin',
    loginId: 'login-buyer',
  };

  function accountFront(socket: string, ensured: string[], modes: string[]) {
    const refusals: string[] = [];
    const forwarder = new FrontForwarder();
    cleanups.push(() => forwarder.close());
    const local = {
      admit: () => undefined,
      embedRefusal: async () => undefined,
      // 買方管理員打不開這條（不是他開的）：打不打得開那一道一律拒
      accountRefusal: async (pathname: string) => {
        refusals.push(pathname);
        return Response.json({ type: 'error', error: THREAD_NOT_OWNED, message: '不是你的' });
      },
      handle: async () => new Response('local', { status: 418 }),
      close: async () => {},
      stopAdmission: () => {},
    } as unknown as IdleSweepingWireHandler;
    const handler = createFrontWireHandler({
      downlinks: noHold(),
      local,
      supervisor: supervisorAnswering(socket, ensured, modes),
      forwarder,
      auth: { authenticate: () => BUYER },
    });
    return { handler, refusals };
  }

  it('/log 留在前台本地答，排在打不打得開那一道之前，不為它起對話行程', async () => {
    const upstream = await conversation((_request, response) => response.end('{}'));
    const ensured: string[] = [];
    const { handler, refusals } = accountFront(upstream.socket, ensured, []);
    const response = await handler.handle(
      new Request('http://nexus.test/threads/t1/log', {
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(response.status).toBe(418);
    expect(refusals).toEqual([]);
    expect(ensured).toEqual([]);
    expect(upstream.seen).toEqual([]);
  });

  it('嵌入路由打 /log：404，不到本地那支', async () => {
    const upstream = await conversation((_request, response) => response.end('{}'));
    const ensured: string[] = [];
    const { handler } = front(upstream.socket, () => ({ ok: true, principal: ALICE }), ensured);
    const response = await handler.handle(
      new Request('http://nexus.test/embed/threads/t1/log', {
        headers: { cookie: 'nexus_embed=x' },
      }),
    );
    expect(response.status).toBe(404);
    expect(ensured).toEqual([]);
  });

  it('/events 過打不打得開那一道；過了用 read-only 轉給對話行程', async () => {
    const upstream = await conversation((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ type: 'success', result: { events: [], next: null } }));
    });
    const ensured: string[] = [];
    const modes: string[] = [];
    const { handler, refusals } = accountFront(upstream.socket, ensured, modes);
    const refused = await handler.handle(
      new Request('http://nexus.test/threads/t1/events?from=0', {
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(((await refused.json()) as { error: string }).error).toBe(THREAD_NOT_OWNED);
    expect(refusals).toEqual(['/threads/t1/events']);
    expect(ensured).toEqual([]);

    const { handler: plain, modes: plainModes } = front(
      upstream.socket,
      () => ({ ok: true, principal: ALICE }),
      ensured,
    );
    const forwarded = await plain.handle(
      new Request('http://nexus.test/threads/t1/events?from=0', {
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(forwarded.status).toBe(200);
    expect(ensured).toEqual(['t1']);
    expect(plainModes).toEqual(['read-only']);
  });
});
