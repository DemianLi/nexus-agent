/**
 * 宿主的 MCP 連線池：**真的起 stdio 子行程**，用 `pgrep -f` 數
 * server 那一側。plugin 經 `createHostServicesPlugin` 拿到池，跟 serve 交池的方式一樣；每一次 `loadPlugins` 是一份組裝（一條 thread）。
 *
 * 退避的逐毫秒判準在 [`supervisor.test.ts`](../../nexus-mcp-pool/src/supervisor.test.ts)；serve 上的行程數在 harness 的 `mcp-shared-connection.test.ts`。
 */

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tool } from '@langchain/core/tools';
import { CHANNEL_SERVICE, createHostServicesPlugin } from '@nexus/core';
import { loadPlugins, mcpEntry, orThrow } from './load-with-adapter.js';
import { pidsOf } from '@nexus/core/src/test-pids.fixture.js';
import { killAll, waitFor } from './test-processes.fixture.js';
import type { PluginRegistry, PreToolDecision, PreToolListener } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RELEASE_NOTE } from './fixture-tools.js';
import { McpConnectionPool, McpUnreachableError } from '@nexus/mcp-pool';
import { FIRST_CONNECT_WAIT_MS, MCP_POOL_SERVICE, mcpConfigSchema } from './index.js';
import type { McpPluginOptions } from './index.js';
import type { McpConnectionPoolOptions } from '@nexus/mcp-pool';
import { modelToolNames } from './tool-names.js';

const FIXTURE_SERVER = fileURLToPath(new URL('./fixture-server.ts', import.meta.url));
const MODERN_SERVER = fileURLToPath(new URL('./modern-stdio-server.ts', import.meta.url));
const FAST = { initialDelayMs: 40, maxDelayMs: 160, maxAttempts: 5 } as const;
const TOOL = 'mcp__srv__fetch_release_note';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** 一份池，測試結束時關；`logged` 是池的日誌（serve 給伺服器日誌），`errors` 是 dsh 寫成 error 級的那幾句。 */
function pool(
  extra: Pick<McpConnectionPoolOptions, 'firstAcquireWaitMs' | 'sharedAcquireWaitMs'> = {},
): {
  pool: McpConnectionPool;
  logged: string[];
  errors: string[];
} {
  const logged: string[] = [];
  const errors: string[] = [];
  const created = new McpConnectionPool({
    log: (message) => logged.push(message),
    error: (message) => errors.push(message),
    ...extra,
  });
  cleanup.push(() => created.close());
  return { pool: created, logged, errors };
}

/** 一列設定，帶獨一無二的記號；`flag` 存在時 server 一啟動就退出（模擬起不來）。 */
function row(overrides: Partial<McpPluginOptions> = {}) {
  const marker = `--marker-${randomUUID()}`;
  const dir = mkdtempSync(join(tmpdir(), 'nexus-mcp-pool-'));
  cleanup.push(() => {
    killAll(pidsOf(marker));
    rmSync(dir, { recursive: true, force: true });
  });
  const flag = join(dir, 'down');
  const options: McpPluginOptions = {
    serverName: 'srv',
    connection: {
      transport: 'stdio',
      command: process.execPath,
      args: ['--import', 'tsx', FIXTURE_SERVER, marker],
      env: { FIXTURE_EXIT_IF_FILE: flag },
    },
    approval: { default: 'allow' },
    reconnect: FAST,
    ...overrides,
  };
  return {
    options,
    pids: () => pidsOf(marker),
    down: () => writeFileSync(flag, ''),
    up: () => unlinkSync(flag),
  };
}

/** 一列接新協議 server 的設定；`hang()` 之後起的子行程讀著 stdin 卻永遠不回 initialize（同 `reconnect.test.ts` 的 #1543）。 */
function hangRow() {
  const marker = `--marker-${randomUUID()}`;
  const dir = mkdtempSync(join(tmpdir(), 'nexus-mcp-pool-hang-'));
  cleanup.push(() => {
    // 被丟下的握手要等到 SDK 的請求逾時才有人收；測試自己收掉，不留給別的測試檔的 pgrep。
    killAll(pidsOf(marker));
    rmSync(dir, { recursive: true, force: true });
  });
  const flag = join(dir, 'hang');
  const options: McpPluginOptions = {
    serverName: 'srv',
    connection: {
      transport: 'stdio',
      command: process.execPath,
      args: ['--import', 'tsx', MODERN_SERVER, marker],
      env: { FIXTURE_HANG_IF_FILE: flag },
    },
    approval: { default: 'allow' },
    reconnect: FAST,
  };
  return { options, pids: () => pidsOf(marker), hang: () => writeFileSync(flag, '') };
}

/** 一份組裝（一條 thread）：池經宿主服務交進去。 */
async function assemble(shared: McpConnectionPool, options: McpPluginOptions) {
  const loaded = await loadPlugins([
    createHostServicesPlugin({ [MCP_POOL_SERVICE]: shared }),
    mcpEntry(options),
  ]);
  cleanup.push(() => loaded.dispose());
  return loaded;
}

function invoke(registry: PluginRegistry, name = TOOL, args: unknown = { topic: 'x' }) {
  const found = registry.tools.resolve(name)?.value;
  if (found === undefined) throw new Error(`沒有註冊 ${name}`);
  return orThrow(found.invoke(args as never));
}

const warned = (registry: PluginRegistry): string[] =>
  registry.logger.warnings().map(({ message }) => message);

/** 放棄後隱藏工具的那顆 middleware 現在讓模型看到哪些名字（同 `reconnect.test.ts`）。 */
function visible(registry: PluginRegistry): string[] {
  const guard = registry.middleware
    .list()
    .map(
      (entry) =>
        (entry.value as { middleware?: { name?: string; wrapModelCall?: unknown } }).middleware,
    )
    .find((middleware) => middleware?.name === 'mcp-tools-guard:srv');
  if (guard === undefined) return [];
  const wrap = guard.wrapModelCall as (
    request: { tools: { name: string }[] },
    handler: (request: { tools: { name: string }[] }) => unknown,
  ) => unknown;
  let names: string[] = [];
  void wrap({ tools: [{ name: TOOL }] }, (request) => {
    names = request.tools.map((t) => t.name);
    return undefined;
  });
  return names;
}

describe('同一份設定整個池一份連線', () => {
  it('三份組裝同時取用：只起 1 個子行程；各有自己的工具物件、名字與定義相同、都叫得動；撤掉一份不關連線', async () => {
    // 三份都要等到同一條第一次連線落定；產品預設的期限在慢的機器上等不到。比本測試的逾時短。
    const { pool: shared } = pool({ sharedAcquireWaitMs: 25_000 });
    const r = row();
    const [a, b, c] = await Promise.all([
      assemble(shared, r.options),
      assemble(shared, r.options),
      assemble(shared, r.options),
    ]);
    expect(r.pids()).toHaveLength(1);
    for (const { registry } of [a, b, c]) {
      // 池裡的物件沒被第一份改過名：每一份都是 `mcp__srv__<raw>`，不是疊兩層前綴。
      expect(modelToolNames(registry)).toContain(TOOL);
      expect(String(await invoke(registry))).toContain(RELEASE_NOTE);
    }
    const objects = [a, b, c].map(({ registry }) => registry.tools.resolve(TOOL)?.value);
    expect(new Set(objects).size).toBe(3);
    const definition = (registry: PluginRegistry) => {
      const tool = registry.tools.resolve(TOOL)?.value;
      return JSON.stringify({ description: tool?.description, schema: tool?.schema });
    };
    expect(new Set([a, b, c].map(({ registry }) => definition(registry))).size).toBe(1);

    await a.dispose();
    expect(r.pids()).toHaveLength(1);
    expect(String(await invoke(b.registry))).toContain(RELEASE_NOTE);

    await shared.close();
    await waitFor(() => r.pids().length === 0);
  }, 30_000);
});

describe('池的鍵', () => {
  it('組裝照這次有沒有人可以回答取鍵：一份有 human 答題管道、一份沒有，各起一個子行程', async () => {
    const { pool: shared } = pool();
    const r = row();
    const human = await loadPlugins([
      createHostServicesPlugin({
        [CHANNEL_SERVICE]: { kind: 'human' },
        [MCP_POOL_SERVICE]: shared,
      }),
      mcpEntry(r.options),
    ]);
    cleanup.push(() => human.dispose());
    const none = await assemble(shared, r.options);
    for (const { registry } of [human, none]) {
      expect(String(await invoke(registry))).toContain(RELEASE_NOTE);
    }
    // 拿設定上的旗標（出廠 true）取鍵的話，兩份落在同一把鍵上，只起 1 個。
    expect(r.pids()).toHaveLength(2);
  }, 30_000);

  it('只改 repeatable：不多起子行程；名字沒列出的那一份警告', async () => {
    const { pool: shared } = pool();
    const r = row();
    const before = await assemble(shared, r.options);
    const after = await assemble(shared, {
      ...r.options,
      repeatable: ['fetch_release_note', 'no_such_tool'],
    });
    expect(r.pids()).toHaveLength(1);
    expect(warned(before.registry)).toEqual([]);
    expect(warned(after.registry)).toEqual([
      expect.stringContaining('的 repeatable 有 tools/list 沒列出的名字：no_such_tool（'),
    ]);
  }, 30_000);
});

describe('第一次就連不上', () => {
  it('failOnStartupError: true：拋，池裡不留；server 恢復之後下一次取用重新連', async () => {
    const { pool: shared } = pool();
    const r = row({ failOnStartupError: true });
    r.down();
    // 原因鏈上是那一型：宿主靠它分辨「server 起不來」與別的錯（#4401）。
    await expect(assemble(shared, r.options)).rejects.toMatchObject({
      cause: expect.any(McpUnreachableError),
    });
    // 不在背景重試：過了好幾個退避間隔也沒有新的子行程。
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(r.pids()).toEqual([]);

    r.up();
    const { registry } = await assemble(shared, r.options);
    expect(String(await invoke(registry))).toContain(RELEASE_NOTE);
  }, 30_000);

  it('failOnStartupError: true 而工具註冊不上：server 活著，拋的不是「起不來」那一型（#4401）', async () => {
    const { pool: shared } = pool();
    const r = row({ failOnStartupError: true });
    const squatter = {
      plugin: {
        name: 'squatter',
        apply: (registry: PluginRegistry) =>
          void registry.tools.register(
            tool(() => '別人的', { name: TOOL, description: '佔名', schema: z.object({}) }),
          ),
      },
    };
    const loading = loadPlugins([
      squatter,
      createHostServicesPlugin({ [MCP_POOL_SERVICE]: shared }),
      mcpEntry(r.options),
    ]);
    await expect(loading).rejects.toThrow(TOOL);
    await expect(loading).rejects.not.toMatchObject({ cause: expect.any(McpUnreachableError) });
  }, 30_000);

  it('沒寫 failOnStartupError：這份組裝沒有工具並警告；背景重試連上之後新組裝有、舊的照偏離 2 沒有', async () => {
    const { pool: shared, logged } = pool();
    const r = row({ reconnect: { ...FAST, maxAttempts: 1000 } });
    r.down();
    const before = await assemble(shared, r.options);
    expect(modelToolNames(before.registry)).toEqual([]);
    expect(
      warned(before.registry).some((m) => m.includes('連不上、列不出工具或工具註冊不上')),
    ).toBe(true);

    r.up();
    await waitFor(() => logged.some((m) => m.startsWith('mcp-client(srv): reconnected')));
    expect(r.pids()).toHaveLength(1);
    const after = await assemble(shared, r.options);
    expect(String(await invoke(after.registry))).toContain(RELEASE_NOTE);
    expect(modelToolNames(before.registry)).toEqual([]);
    // 重試的進度寫進池的日誌，不寫進哪一份組裝。
    expect(logged.some((m) => m.startsWith('mcp-client(srv): connection failed; retrying'))).toBe(
      true,
    );
    expect(warned(after.registry)).toEqual([]);
    expect(r.pids()).toHaveLength(1);
  }, 30_000);
});

describe('第一次握手卡住（PM 審查擋 1）', () => {
  it('別的組裝最多等期限就落定（沒有工具並警告），卡住的那一份還沒落定；關池在期限內落定，卡住的那一份跟著落定', async () => {
    const { pool: shared, logged, errors } = pool();
    const h = hangRow();
    h.hang();
    let firstSettled = false;
    const first = assemble(shared, h.options).finally(() => {
      firstSettled = true;
    });
    await waitFor(() => h.pids().length > 0);

    const started = Date.now();
    const second = await assemble(shared, h.options);
    const waited = Date.now() - started;
    console.log(`#1677 擋 1：第二份組裝等了 ${String(waited)} ms`);
    expect(waited).toBeGreaterThanOrEqual(FIRST_CONNECT_WAIT_MS - 100);
    expect(waited).toBeLessThan(FIRST_CONNECT_WAIT_MS + 3000);
    expect(firstSettled).toBe(false);
    expect(modelToolNames(second.registry)).toEqual([]);
    expect(warned(second.registry).some((m) => m.includes('still connecting after 5000ms'))).toBe(
      true,
    );

    const closing = Date.now();
    await shared.close();
    const closed = Date.now() - closing;
    console.log(`#1677 擋 1：關池花了 ${String(closed)} ms`);
    expect(closed).toBeLessThan(6000);
    // 收不乾淨的那句是 dsh 的 error 級，走池的 `error`，不混進一般進度。
    const unconfirmed =
      'mcp-client(srv): transport closure could not be confirmed during disposal — server shutdown may be incomplete';
    expect(errors).toContain(unconfirmed);
    expect(logged).not.toContain(unconfirmed);
    await waitFor(() => firstSettled, 2000);
    expect(modelToolNames((await first).registry)).toEqual([]);
  }, 40_000);
});

describe('建立那一份的取用的期限（#2125）', () => {
  /** 組一份，過 `ms` 之後落定了沒。 */
  async function settledAfter(shared: McpConnectionPool, options: McpPluginOptions, ms: number) {
    let settled = false;
    void assemble(shared, options).then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((resolve) => setTimeout(resolve, ms));
    return settled;
  }

  it('沒帶 firstAcquireWaitMs（serve 的池）：建立那一份照舊等到第一次連線落定', async () => {
    const { pool: shared } = pool();
    const h = hangRow();
    h.hang();
    expect(await settledAfter(shared, h.options, 1500)).toBe(false);
  }, 20_000);

  it('帶了、沒寫 failOnStartupError：建立那一份到期就落定，沒有工具並警告', async () => {
    const { pool: shared } = pool({ firstAcquireWaitMs: 300 });
    const h = hangRow();
    h.hang();
    const started = Date.now();
    const { registry } = await assemble(shared, h.options);
    expect(Date.now() - started).toBeLessThan(300 + 2000);
    expect(modelToolNames(registry)).toEqual([]);
    expect(warned(registry).some((m) => m.includes('still connecting after 300ms'))).toBe(true);
  }, 20_000);

  it('帶了、寫了 failOnStartupError：照舊等到落定（連不上要算掉，判法同 serve）', async () => {
    const { pool: shared } = pool({ firstAcquireWaitMs: 300 });
    const h = hangRow();
    h.hang();
    expect(await settledAfter(shared, { ...h.options, failOnStartupError: true }, 1500)).toBe(
      false,
    );
  }, 20_000);
});

describe('斷線空窗裡組的 thread（PM 審查擋 2）', () => {
  it('照最近一代登記工具；空窗期呼叫回 disconnected；重連之後同一條叫得動', async () => {
    const { pool: shared, logged } = pool();
    const r = row({ reconnect: { ...FAST, maxAttempts: 1000 } });
    await assemble(shared, r.options);
    r.down();
    killAll(r.pids());
    await waitFor(() =>
      logged.some((m) => m.startsWith('mcp-client(srv): connection lost; reconnecting')),
    );

    const gap = await assemble(shared, r.options);
    expect(modelToolNames(gap.registry)).toContain(TOOL);
    expect(visible(gap.registry)).toEqual([TOOL]);
    expect(warned(gap.registry)).toEqual([]);
    await expect(invoke(gap.registry)).rejects.toThrow('mcp-client(srv): server is disconnected');

    r.up();
    await waitFor(() => logged.some((m) => m.startsWith('mcp-client(srv): reconnected')));
    expect(String(await invoke(gap.registry))).toContain(RELEASE_NOTE);
    expect(r.pids()).toHaveLength(1);
  }, 30_000);
});

describe('放棄重連之後（Q5 (b)）', () => {
  it('開著的組裝照舊隱藏工具、呼叫說已放棄；下一份組裝取用時重開，拿得到工具', async () => {
    const { pool: shared, logged } = pool();
    const r = row({ reconnect: { initialDelayMs: 20, maxDelayMs: 40, maxAttempts: 2 } });
    const old = await assemble(shared, r.options);
    expect(visible(old.registry)).toEqual([TOOL]);

    r.down();
    killAll(r.pids());
    await waitFor(() => logged.some((m) => m.includes('giving up after 2 consecutive')));
    expect(visible(old.registry)).toEqual([]);

    r.up();
    const fresh = await assemble(shared, r.options);
    expect(visible(fresh.registry)).toEqual([TOOL]);
    expect(String(await invoke(fresh.registry))).toContain(RELEASE_NOTE);
    // 開著的那一份停在舊的監督者上：重開不讓它的工具又露出來、又叫得動。
    expect(visible(old.registry)).toEqual([]);
    await expect(invoke(old.registry)).rejects.toThrow('reconnection was given up');
    expect(r.pids()).toHaveLength(1);
  }, 30_000);
});

describe('重連關掉、第一次就連不上', () => {
  it('記的是「第一次就連不上」那一句，不是掉線；下一份組裝重新連', async () => {
    const { pool: shared, logged } = pool();
    const r = row({ reconnect: { ...FAST, enabled: false } });
    r.down();
    const before = await assemble(shared, r.options);
    expect(modelToolNames(before.registry)).toEqual([]);
    expect(logged).toContain(
      'mcp-client(srv): connection failed and reconnect is disabled — no tools were registered; the next assembly connects again',
    );
    expect(logged.some((m) => m.includes('connection lost'))).toBe(false);

    r.up();
    const after = await assemble(shared, r.options);
    expect(String(await invoke(after.registry))).toContain(RELEASE_NOTE);
  }, 30_000);
});

describe('關池', () => {
  it('收掉每一份（含被重開取代的），之後取用被拒', async () => {
    const { pool: shared } = pool();
    const one = row();
    const two = row();
    await assemble(shared, one.options);
    await assemble(shared, two.options);
    expect(one.pids()).toHaveLength(1);
    expect(two.pids()).toHaveLength(1);
    await shared.close();
    await waitFor(() => one.pids().length === 0 && two.pids().length === 0);
    await expect(shared.acquire(mcpConfigSchema.parse(one.options), false)).rejects.toThrow(
      '已經關了',
    );
  }, 30_000);
});

describe('核准閘門（#1622；#1677 驗收 L）', () => {
  const BOTTOM: PreToolDecision = { kind: 'deny', reason: '鏈底' };
  const decide = (gate: PreToolListener, name: string) =>
    gate({ name, args: {}, callId: 'c' }, () => Promise.resolve(BOTTOM));

  it('標了 repeatable 照樣問', async () => {
    const { pool: shared } = pool();
    const r = row({ approval: { default: 'ask' }, repeatable: ['fetch_release_note'] });
    const { registry } = await assemble(shared, r.options);
    const listeners = registry.approvals.listeners();
    expect(listeners).toHaveLength(1);
    expect((await decide(listeners[0]!.value, TOOL)).kind).toBe('ask');
  }, 30_000);

  it('掛上當下連不上、背景重試連上之後：新組裝的閘門照樣生效；連不上那段的組裝不留閘門；閘門一份註冊表一顆', async () => {
    const { pool: shared, logged } = pool();
    const r = row({ approval: { default: 'ask' }, reconnect: { ...FAST, maxAttempts: 1000 } });
    r.down();
    const before = await assemble(shared, r.options);
    expect(before.registry.approvals.listeners()).toEqual([]);

    r.up();
    await waitFor(() => logged.some((m) => m.startsWith('mcp-client(srv): reconnected')));
    const [one, two] = await Promise.all([
      assemble(shared, r.options),
      assemble(shared, r.options),
    ]);
    for (const { registry } of [one, two]) {
      const listeners = registry.approvals.listeners();
      expect(listeners).toHaveLength(1);
      expect((await decide(listeners[0]!.value, TOOL)).kind).toBe('ask');
    }
    expect(before.registry.approvals.listeners()).toEqual([]);
  }, 30_000);
});
