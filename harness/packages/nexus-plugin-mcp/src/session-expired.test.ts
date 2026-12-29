import { createHostServicesPlugin } from '@nexus/core';
import type { PluginRegistry } from '@nexus/core';
import { McpConnectionPool } from '@nexus/mcp-pool';
import { afterEach, describe, expect, it } from 'vitest';
import { RELEASE_NOTE } from './fixture-tools.js';
import { startLegacyHttp, startSessionHttp } from './http-fixtures.js';
import type { HttpFixture } from './http-fixtures.js';
import { MCP_POOL_SERVICE } from './index.js';
import { loadPlugins, mcpEntry, orThrow } from './load-with-adapter.js';
import { MEMO_TEXT, MEMO_URI } from './resource-fixtures.js';

const FAST = { initialDelayMs: 40, maxDelayMs: 160, maxAttempts: 5 } as const;
const TOOL = 'mcp__srv__fetch_release_note';
const PAST_FIRST_BACKOFF_MS = FAST.initialDelayMs * 10;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function started<T extends HttpFixture>(starting: Promise<T>): Promise<T> {
  const server = await starting;
  cleanup.push(() => server.close());
  return server;
}

const row = (url: string) =>
  mcpEntry({
    serverName: 'srv',
    connection: { transport: 'http', url },
    approval: { default: 'allow' },
    reconnect: FAST,
  });

async function assemble(url: string, servePool?: McpConnectionPool): Promise<PluginRegistry> {
  const loaded = await loadPlugins([
    ...(servePool === undefined
      ? []
      : [createHostServicesPlugin({ [MCP_POOL_SERVICE]: servePool })]),
    row(url),
  ]);
  cleanup.push(() => loaded.dispose());
  return loaded.registry;
}

function invoke(registry: PluginRegistry, name = TOOL, args: unknown = { topic: 'x' }) {
  const found = registry.tools.resolve(name)?.value;
  if (found === undefined) throw new Error(`沒有註冊 ${name}`);
  return orThrow(found.invoke(args as never));
}

const readMemo = (registry: PluginRegistry) =>
  invoke(registry, 'read_mcp_resource', { server: 'srv', uri: MEMO_URI });

const initializes = (server: HttpFixture): number =>
  server.requests.filter((request) => request.rpcMethods.includes('initialize')).length;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function recovered(call: () => Promise<unknown>): Promise<string> {
  const start = Date.now();
  for (;;) {
    try {
      return String(await call());
    } catch (error) {
      if (Date.now() - start > 5_000) throw error;
      await pause(25);
    }
  }
}

describe('server 忘掉 session', () => {
  it('這一次工具呼叫失敗，下一次在新一代成功', async () => {
    const server = await started(startSessionHttp());
    const registry = await assemble(server.url);
    expect(String(await invoke(registry))).toContain(RELEASE_NOTE);

    await server.forgetSessions();
    await expect(invoke(registry)).rejects.toThrow(/Session not found/u);
    expect(await recovered(() => invoke(registry))).toContain(RELEASE_NOTE);

    expect(initializes(server)).toBe(2);
    const logged = registry.logger.warnings().map(({ message }) => message);
    expect(
      logged.some((m) => m.includes('connection lost; reconnecting in 40ms (attempt 1/5)')),
    ).toBe(true);
    expect(logged.some((m) => m.includes('reconnected (attempt 1/5)'))).toBe(true);
  });

  it('資源工具撞到的也一樣', async () => {
    const server = await started(startSessionHttp());
    const registry = await assemble(server.url);
    expect(String(await readMemo(registry))).toContain(MEMO_TEXT);

    await server.forgetSessions();
    await expect(readMemo(registry)).rejects.toThrow(/Session not found/u);
    expect(await recovered(() => readMemo(registry))).toContain(MEMO_TEXT);
    expect(initializes(server)).toBe(2);
  });

  it('serve 的連線池：一條 thread 撞到，之後組的 thread 用新一代；網址帶 query（錯誤是遮過的複本）也認得', async () => {
    const server = await started(startSessionHttp());
    const url = `${server.url}?token=query-secret-value`;
    const pool = new McpConnectionPool({ log: () => {}, error: () => {} });
    cleanup.push(() => pool.close());
    const first = await assemble(url, pool);
    expect(String(await invoke(first))).toContain(RELEASE_NOTE);

    await server.forgetSessions();
    await expect(invoke(first)).rejects.toThrow(/Session not found/u);
    expect(await recovered(() => invoke(first))).toContain(RELEASE_NOTE);
    const second = await assemble(url, pool);
    expect(String(await invoke(second))).toContain(RELEASE_NOTE);
    expect(initializes(server)).toBe(2);
  });
});

describe('不算掉線', () => {
  it('沒有 session id 的 404：連線不動', async () => {
    const server = await started(startLegacyHttp());
    const registry = await assemble(server.url);
    server.failRpcMethod('tools/call', false, 404);
    await expect(invoke(registry)).rejects.toThrow(/injected failure/u);
    server.failRpcMethod(undefined);
    await pause(PAST_FIRST_BACKOFF_MS);
    expect(String(await invoke(registry))).toContain(RELEASE_NOTE);
    expect(initializes(server)).toBe(1);
    expect(registry.logger.warnings()).toEqual([]);
  });

  it('帶 session id 的其他狀態碼：連線不動', async () => {
    const server = await started(startSessionHttp());
    const registry = await assemble(server.url);
    server.failRpcMethod('tools/call', false, 500);
    await expect(invoke(registry)).rejects.toThrow(/injected failure/u);
    server.failRpcMethod(undefined);
    await pause(PAST_FIRST_BACKOFF_MS);
    expect(String(await invoke(registry))).toContain(RELEASE_NOTE);
    expect(initializes(server)).toBe(1);
    expect(registry.logger.warnings()).toEqual([]);
  });
});
