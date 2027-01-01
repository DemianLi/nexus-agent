import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FrameReader, PROTOCOL_VERSION, frame } from '@nexus/host-bridge';
import { afterEach, describe, expect, it } from 'vitest';

import {
  McpControlError,
  createMcpAdminHost,
  frontMcpAdminHost,
  type McpAdminHost,
} from './mcp-admin-host.js';

type Reply = { ok: unknown } | { error: { code: string; message: string } };

interface FakeHost {
  readonly path: string;
  readonly calls: Record<string, unknown>[];
  readonly hellos: Record<string, unknown>[];
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fakeHost(reply: (call: Record<string, unknown>) => Reply): Promise<FakeHost> {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-admin-'));
  const path = join(dir, 'host.sock');
  const calls: Record<string, unknown>[] = [];
  const hellos: Record<string, unknown>[] = [];
  const server: Server = createServer((socket) => {
    const reader = new FrameReader();
    socket.on('data', (chunk: Buffer) => {
      for (const payload of reader.push(chunk)) {
        const message = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
        if (message.type === 'hello') {
          hellos.push(message);
          socket.write(
            frame(Buffer.from(JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION }))),
          );
        } else if (message.type === 'call') {
          calls.push(message);
          const answer = { type: 'result', side: 'c', id: message.id, ...reply(message) };
          socket.write(frame(Buffer.from(JSON.stringify(answer))));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  cleanups.push(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, calls, hellos };
}

function adminHost(host: FakeHost, token: () => string | undefined = () => 'tok'): McpAdminHost {
  const admin = createMcpAdminHost({ hostSocket: host.path, token, log: () => undefined });
  cleanups.unshift(async () => admin.close());
  return admin;
}

const LIVE = { label: 'docs#1', status: 'connected', attempt: null, maxAttempts: 5 };

describe('createMcpAdminHost', () => {
  it('帶 token 連宿主，叫 mcp/client 的 control，回宿主給的狀態', async () => {
    const host = await fakeHost(() => ({ ok: [LIVE] }));
    const admin = adminHost(host);
    expect(await admin.control('docs', 'disable')).toEqual([LIVE]);
    expect(await admin.control('docs', 'status')).toEqual([LIVE]);
    expect(host.hellos).toEqual([{ type: 'hello', version: PROTOCOL_VERSION, token: 'tok' }]);
    expect(
      host.calls.map(({ service, method, payload }) => ({ service, method, payload })),
    ).toEqual([
      { service: 'mcp/client', method: 'control', payload: { server: 'docs', action: 'disable' } },
      { service: 'mcp/client', method: 'control', payload: { server: 'docs', action: 'status' } },
    ]);
  });

  it('token 叫的當下才讀：還沒拿到回 unavailable、不連；拿到之後連得上', async () => {
    const host = await fakeHost(() => ({ ok: [] }));
    const given: { token?: string } = {};
    const admin = adminHost(host, () => given.token);
    await expect(admin.control('docs', 'status')).rejects.toMatchObject({
      name: 'McpControlError',
      kind: 'unavailable',
      message: '還沒拿到連宿主的 token',
    });
    expect(host.hellos).toEqual([]);
    given.token = 'later';
    expect(await admin.control('docs', 'status')).toEqual([]);
    expect(host.hellos).toEqual([{ type: 'hello', version: PROTOCOL_VERSION, token: 'later' }]);
  });

  it('宿主做不了（service_error）是 refused，帶宿主的原因', async () => {
    const host = await fakeHost(() => ({
      error: { code: 'service_error', message: '池裡沒有叫 docs 的連線' },
    }));
    await expect(adminHost(host).control('docs', 'disable')).rejects.toEqual(
      new McpControlError('refused', '池裡沒有叫 docs 的連線'),
    );
  });

  it('宿主拒絕這條連線（denied）是 unavailable', async () => {
    const host = await fakeHost(() => ({
      error: { code: 'denied', message: 'mcp/client/control 只收前台的呼叫' },
    }));
    await expect(adminHost(host).control('docs', 'disable')).rejects.toMatchObject({
      kind: 'unavailable',
      message: 'mcp/client/control 只收前台的呼叫',
    });
  });

  it('宿主回的狀態讀不懂是 unavailable', async () => {
    const host = await fakeHost(() => ({ ok: [{ label: 'docs#1' }] }));
    await expect(adminHost(host).control('docs', 'status')).rejects.toMatchObject({
      kind: 'unavailable',
      message: '宿主回的狀態讀不懂',
    });
  });
});

describe('宿主回的 retry 與 failure', () => {
  async function read(extra: Record<string, unknown>) {
    const host = await fakeHost(() => ({ ok: [{ ...LIVE, status: 'gave-up', ...extra }] }));
    const [connection] = await adminHost(host).control('docs', 'status');
    return JSON.parse(JSON.stringify(connection)) as Record<string, unknown>;
  }
  const GAVE_UP = { ...LIVE, status: 'gave-up' };

  it('照原樣交出去；不認得的代碼也收', async () => {
    const failure = { code: 'auth', httpStatus: 401, at: 1_798_700_000_000 };
    expect(await read({ retry: 'scheduled', failure })).toEqual({
      ...GAVE_UP,
      retry: 'scheduled',
      failure,
    });
    const later = { code: 'from-a-newer-host', at: 1 };
    expect(await read({ failure: later })).toEqual({ ...GAVE_UP, failure: later });
  });

  it('沒有、是 null、不認得或形狀不對：當作沒有，狀態照樣讀得出來', async () => {
    expect(await read({})).toEqual(GAVE_UP);
    for (const bad of [null, 'later', 3, {}, { code: 'auth' }, { code: 7, at: 1 }]) {
      expect(await read({ retry: bad, failure: bad })).toEqual(GAVE_UP);
    }
  });

  it('狀態碼不對只丟狀態碼；多出來的欄位不往外送', async () => {
    const failure = { code: 'http', httpStatus: 'FAKE-secret', at: 1, message: 'FAKE-secret' };
    expect(await read({ failure })).toEqual({ ...GAVE_UP, failure: { code: 'http', at: 1 } });
  });
});

describe('frontMcpAdminHost', () => {
  it('single（沒有前台）沒有宿主；有前台就用前台的 token 連，沒連過也關得掉', async () => {
    expect(frontMcpAdminHost(undefined, '/nowhere')).toBeUndefined();
    expect(() =>
      frontMcpAdminHost({ supervisor: { hostToken: undefined } }, '/nowhere')?.close(),
    ).not.toThrow();
    const host = await fakeHost(() => ({ ok: [LIVE] }));
    const admin = frontMcpAdminHost({ supervisor: { hostToken: 'front-tok' } }, host.path);
    if (admin === undefined) throw new Error('有前台卻沒有宿主');
    cleanups.unshift(async () => admin.close());
    expect(await admin.control('docs', 'status')).toEqual([LIVE]);
    expect(host.hellos).toEqual([{ type: 'hello', version: PROTOCOL_VERSION, token: 'front-tok' }]);
  });
});
