/**
 * `callId` 只是給組合行程對核准用的：帶上它不能讓原本送得出去的呼叫送不出去（#4261）。這裡接真的 `PairClient`，
 * 「送不送得出去」由真的編碼器判，不由假的橋判。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ABSENT_HOST_BRIDGE,
  decodePairMessage,
  encodePairMessage,
  frame,
  PAIR_PROTOCOL_VERSION,
  PairClient,
  PairFrameReader,
  type Json,
  type PairMessage,
} from '@nexus/host-bridge';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createCompositionMcpLink,
  MCP_CALL_METHOD,
  MCP_OPEN_METHOD,
} from './composition-mcp-bridge.js';

/** 同 `PAIR_MAX_FRAME`；下面「剛好一框」那幾格在常數不同時會紅。 */
const FRAME = 1024 * 1024;

type CallMessage = Extract<PairMessage, { type: 'call' }>;

interface Rig {
  readonly calls: CallMessage[];
  call(callId: unknown, params?: string): Promise<Json>;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** 假的組合行程：`mcp_open` 回 ready、`mcp_watch` 掛著、`mcp_call` 記下來再照 `answer` 回。 */
async function rig(answer: 'ok' | 'too_large' = 'ok'): Promise<Rig> {
  const calls: CallMessage[] = [];
  const sockets: Socket[] = [];
  const reply = (socket: Socket, message: PairMessage) => {
    socket.write(frame(encodePairMessage(message)));
  };
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    const reader = new PairFrameReader();
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      for (const bytes of reader.push(chunk)) {
        const message = decodePairMessage(bytes);
        if (message.type === 'hello') {
          reply(socket, { type: 'hello', version: PAIR_PROTOCOL_VERSION });
        } else if (message.type === 'call' && message.method === MCP_OPEN_METHOD) {
          const ok = { binding: 7, ready: { chunks: 0, bytes: 0 } };
          reply(socket, { type: 'result', side: 'l', id: message.id, ok });
        } else if (message.type === 'call' && message.method === MCP_CALL_METHOD) {
          calls.push(message);
          reply(
            socket,
            answer === 'ok'
              ? { type: 'result', side: 'l', id: message.id, ok: 'done' }
              : {
                  type: 'result',
                  side: 'l',
                  id: message.id,
                  error: { code: 'too_large', message: '結果超過一框' },
                },
          );
        }
      }
    });
  });
  const dir = mkdtempSync(join(tmpdir(), 'mcpf-'));
  const socketPath = join(dir, 's');
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const client = await PairClient.connect({ socketPath, startupDeadlineMs: 10_000 });
  cleanups.push(() => {
    client.close();
    for (const socket of sockets) socket.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const link = createCompositionMcpLink();
  link.connect(client);
  const host = link.bridge(ABSENT_HOST_BRIDGE);
  let binding = -1;
  await new Promise<void>((resolve, reject) => {
    host
      .call(
        'mcp/client',
        'open',
        { server: { serverName: 'docs' } },
        { onId: (id) => (binding = id), onChunk: () => resolve() },
      )
      .catch(reject);
  });
  return {
    calls,
    call: (callId, params = '{}') =>
      host.call(
        'mcp/client',
        'call',
        { open: binding, method: 'tools/call', params },
        { callId: callId as string },
      ),
  };
}

/** `mcp_call` 是這條橋上第三次呼叫（open、watch 之後），編號 2。 */
function frameBytes(params: string, callId?: string): number {
  return encodePairMessage({
    type: 'call',
    side: 'l',
    id: 2,
    parent: null,
    method: MCP_CALL_METHOD,
    payload: {
      binding: 7,
      method: 'tools/call',
      params,
      ...(callId !== undefined && { callId }),
    },
  }).length;
}

/** 在 JSON 裡編成幾個位元組各不相同的字。 */
const UNITS = [
  ['ASCII', 'a'],
  ['NUL（編成 6 bytes）', '\u0000'],
  ['雙引號（2 bytes）', '"'],
  ['反斜線（2 bytes）', '\\'],
  ['中文（3 bytes）', '長'],
  ['emoji（4 bytes）', '😀'],
] as const;

/** 由 `unit` 組成、帶上它整框剛好 `FRAME + over` 個位元組的 `callId`。 */
function callIdFor(unit: string, params: string, over: number): string {
  const empty = frameBytes(params, '');
  const width = frameBytes(params, unit) - empty;
  const room = FRAME + over - empty;
  return unit.repeat(Math.floor(room / width)) + 'a'.repeat(room % width);
}

async function deliveredWith(callId: unknown, params?: string) {
  const { calls, call } = await rig();
  await expect(call(callId, params)).resolves.toBe('done');
  expect(calls).toHaveLength(1);
  return calls[0]!.payload as Record<string, Json>;
}

describe('callId 與一框的上限', () => {
  it.each(UNITS)('%s：剛好一框時照帶', async (_name, unit) => {
    const callId = callIdFor(unit, '{}', 0);
    expect(frameBytes('{}', callId)).toBe(FRAME);
    expect((await deliveredWith(callId))['callId']).toBe(callId);
  });

  it.each(UNITS)('%s：多 1 byte 就不帶，呼叫照送一次', async (_name, unit) => {
    expect(await deliveredWith(callIdFor(unit, '{}', 1))).toStrictEqual({
      binding: 7,
      method: 'tools/call',
      params: '{}',
    });
  });

  it.each(UNITS)('%s：遠超過也一樣', async (_name, unit) => {
    expect(await deliveredWith(unit.repeat(2 * FRAME))).not.toHaveProperty('callId');
  });

  it('長到整框字串建不出來（JSON.stringify 會丟 RangeError）也照送', async () => {
    expect(await deliveredWith('\u0000'.repeat(90_000_000))).not.toHaveProperty('callId');
  });

  it('落單代理對（編碼器拒收）就不帶', async () => {
    expect(await deliveredWith('call-\ud800')).not.toHaveProperty('callId');
  });

  it.each([null, 5, {}])('不是字串（%j）就不帶：組合行程只收字串', async (callId) => {
    expect(await deliveredWith(callId)).not.toHaveProperty('callId');
  });

  it.each(['', 'c', 'c'.repeat(100)])(
    'params 讓不帶時剛好一框：多出的 callId（長 %#）不帶',
    async (callId) => {
      const params = 'p'.repeat(FRAME - frameBytes(''));
      expect(frameBytes(params)).toBe(FRAME);
      const payload = await deliveredWith(callId, params);
      expect(payload).not.toHaveProperty('callId');
      expect(payload['params']).toBe(params);
    },
  );

  it('params 本身就超過一框：有沒有 callId 都是 host_unavailable、都沒送出去', async () => {
    const params = 'p'.repeat(FRAME);
    const { calls, call } = await rig();
    for (const callId of [undefined, 'call-1', 'a'.repeat(2 * FRAME), 'call-\ud800']) {
      await expect(call(callId, params)).rejects.toMatchObject({ code: 'host_unavailable' });
    }
    expect(calls).toHaveLength(0);
  });

  it('組合行程回 too_large 的那一次已經送出去了：不重送', async () => {
    const { calls, call } = await rig('too_large');
    await expect(call('call-1')).rejects.toBeInstanceOf(Error);
    expect(calls).toHaveLength(1);
  });

  it('很多顆大 callId 同時送：排著的暫停只是晚一點，全部各送到一次、連線沒斷', async () => {
    const { calls, call } = await rig();
    const callId = callIdFor('a', '{}', 0).slice(1);
    const send = async (): Promise<Json> => {
      for (;;) {
        try {
          return await call(callId);
        } catch (error: unknown) {
          if ((error as { code?: unknown }).code !== 'host_unavailable') throw error;
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    };
    await expect(Promise.all(Array.from({ length: 12 }, send))).resolves.toHaveLength(12);
    expect(calls).toHaveLength(12);
  });
});
