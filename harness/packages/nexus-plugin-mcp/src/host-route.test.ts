/**
 * 選路：有宿主的 row 服務與門面，這條 thread 的 MCP 連線走宿主，不用連線池、也不自己連。
 * 宿主是假的：`open` 回清單與 `ready`，`call` 回固定結果；量的是外掛送了什麼、模型叫工具拿到什麼。
 */

import { tool } from '@langchain/core/tools';
import { CHANNEL_SERVICE, createHostServicesPlugin } from '@nexus/core';
import type { PluginRegistry } from '@nexus/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  MCP_CREDENTIALS_SERVICE,
  MCP_HOST_BRIDGE_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_POOL_SERVICE,
} from './index.js';
import type { McpHostRowBuilder, McpPluginOptions } from './index.js';
import { mcpConfigSchema, mountServer } from './index.js';
import type { McpConfig } from './index.js';
import { McpUnreachableError } from '@nexus/mcp-pool';
import type { ToolThread } from '@nexus/tools';
import { HostMcpClient } from './host-pool.js';
import type { HostCaller, HostCallOptionsLike } from './host-pool.js';
import { loadPlugins, mcpEntry } from './load-with-adapter.js';
import { McpRounds } from './rounds.js';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const options: McpPluginOptions = {
  serverName: 'srv',
  connection: { transport: 'http', url: 'https://mcp.example.test/mcp' },
  approval: { default: 'allow' },
};

function chunked(text: string): { chunks: string[]; summary: { chunks: number; bytes: number } } {
  const chunks = text.match(/[\s\S]{1,9}/gu) ?? [];
  return { chunks, summary: { chunks: chunks.length, bytes: Buffer.byteLength(text, 'utf8') } };
}

function fakeHost(opened: Record<string, unknown> = {}) {
  const seen: { method: string; payload: Record<string, unknown> }[] = [];
  let openChunk: ((chunk: unknown) => void) | undefined;
  const caller: HostCaller = {
    call(_service, method, payload, callOptions: HostCallOptionsLike = {}) {
      seen.push({ method, payload: payload as Record<string, unknown> });
      callOptions.onId?.(7);
      if (method === 'open') {
        openChunk = callOptions.onChunk;
        const doc = {
          tools: [
            { name: 'echo', description: 'e', inputSchema: { type: 'object', properties: {} } },
          ],
          instructions: '',
          warning: null,
          ...opened,
        };
        const { chunks, summary } = chunked(JSON.stringify(doc));
        for (const chunk of chunks) callOptions.onChunk?.(chunk);
        callOptions.onChunk?.({ ready: summary });
        return new Promise(() => undefined);
      }
      const { chunks, summary } = chunked(
        JSON.stringify({ content: [{ type: 'text', text: '來自宿主' }] }),
      );
      for (const chunk of chunks) callOptions.onChunk?.(chunk);
      return Promise.resolve(summary);
    },
    onReady: () => () => undefined,
  };
  return { caller, seen, push: (chunk: unknown) => openChunk?.(chunk) };
}

async function mounted(
  services: Record<string, unknown>,
  row: McpPluginOptions = options,
): Promise<{ registry: PluginRegistry; dispose: () => Promise<void> }> {
  const { registry, dispose } = await loadPlugins([
    createHostServicesPlugin({ [CHANNEL_SERVICE]: undefined, ...services }),
    mcpEntry(row),
  ]);
  cleanup.push(dispose);
  return { registry, dispose };
}

function visible(registry: PluginRegistry): string[] {
  const guard = registry.middleware
    .list()
    .map(
      (entry) =>
        (entry.value as { middleware?: { name?: string; wrapModelCall?: unknown } }).middleware,
    )
    .find((middleware) => middleware?.name === 'mcp-tools-guard:srv');
  const wrap = guard?.wrapModelCall as (
    request: { tools: { name: string }[] },
    handler: (request: { tools: { name: string }[] }) => unknown,
  ) => unknown;
  let names: string[] = [];
  void wrap({ tools: [{ name: 'mcp__srv__echo' }, { name: 'read_file' }] }, (request) => {
    names = request.tools.map((t) => t.name);
    return undefined;
  });
  return names;
}

describe('MCP 連線走宿主', () => {
  it.each([
    ['名字寫對', {}, 'echo', []],
    ['名字打錯', {}, 'ecoh', ['ecoh']],
    ['server 回空清單', { tools: [] }, 'echo', ['echo']],
  ])('approval.exempt 核對開回來的清單：%s', async (_case, opened, exempt, unknown) => {
    const host = fakeHost(opened);
    const { registry } = await mounted(
      {
        [MCP_HOST_BRIDGE_SERVICE]: host.caller,
        [MCP_HOST_ROW_SERVICE]: (() => ({ serverName: 'srv' })) satisfies McpHostRowBuilder,
      },
      { ...options, approval: { default: 'ask', exempt: [exempt] } },
    );
    expect(registry.logger.warnings().map(({ message }) => message)).toEqual(
      unknown.map((name) =>
        expect.stringContaining(`"srv" 的 approval.exempt 有 tools/list 沒列出的名字：${name}（`),
      ),
    );
  });

  it('repeatable 核對開回來的清單：只警告沒列出的', async () => {
    const { registry } = await mounted(
      {
        [MCP_HOST_BRIDGE_SERVICE]: fakeHost().caller,
        [MCP_HOST_ROW_SERVICE]: (() => ({ serverName: 'srv' })) satisfies McpHostRowBuilder,
      },
      { ...options, repeatable: ['echo', 'ecoh'] },
    );
    expect(registry.logger.warnings().map(({ message }) => message)).toEqual([
      expect.stringContaining('"srv" 的 repeatable 有 tools/list 沒列出的名字：ecoh（'),
    ]);
  });

  it('有 row 服務與門面：open／call 走宿主，連線池不碰', async () => {
    const host = fakeHost();
    const built: unknown[] = [];
    const row: McpHostRowBuilder = (config, credentials) => {
      built.push([config.serverName, credentials.size]);
      return { serverName: config.serverName, connection: { transport: 'http', url: 'x' } };
    };
    const pool = {
      acquire: () => Promise.reject(new Error('不該走池')),
    };
    const { registry } = await mounted({
      [MCP_HOST_ROW_SERVICE]: row,
      [MCP_HOST_BRIDGE_SERVICE]: host.caller,
      [MCP_POOL_SERVICE]: pool,
    });
    const tool = registry.tools.resolve('mcp__srv__echo')?.value;
    expect(tool).toBeDefined();
    expect(String(await tool?.invoke({}))).toContain('來自宿主');
    expect(built).toEqual([['srv', 0]]);
    expect(host.seen.map((item) => item.method)).toEqual(['open', 'call']);
    expect(host.seen[0]?.payload).toEqual({
      server: { serverName: 'srv', connection: { transport: 'http', url: 'x' } },
      elicitation: false,
    });
    expect(host.seen[1]?.payload).toMatchObject({ open: 7, method: 'tools/call' });
  });

  it('宿主推藏：這一台的工具不放行；推回來就放行', async () => {
    const host = fakeHost();
    const { registry } = await mounted({
      [MCP_HOST_ROW_SERVICE]: (config: { serverName: string }) => ({
        serverName: config.serverName,
        connection: { transport: 'http', url: 'x' },
      }),
      [MCP_HOST_BRIDGE_SERVICE]: host.caller,
    });
    expect(visible(registry)).toEqual(['mcp__srv__echo', 'read_file']);
    host.push({ state: { hidden: true } });
    expect(visible(registry)).toEqual(['read_file']);
    host.push({ state: { hidden: false } });
    expect(visible(registry)).toEqual(['mcp__srv__echo', 'read_file']);
  });

  it('只有門面、沒有 row 服務：不走宿主（沒有宿主的行程把門面掛成一律 host_absent）', async () => {
    const host = fakeHost();
    let acquired = 0;
    const pool = {
      acquire: () => {
        acquired += 1;
        return Promise.reject(new Error('池在這裡被叫到，代表走的是沒有宿主的路'));
      },
    };
    // 池被叫到而拒絕，這一列的 apply 就失敗、掛載整個丟錯：這是「走的是沒有宿主的那條」的可見證據。
    await expect(
      mounted({ [MCP_HOST_BRIDGE_SERVICE]: host.caller, [MCP_POOL_SERVICE]: pool }),
    ).rejects.toThrow('池在這裡被叫到');
    expect(host.seen).toEqual([]);
    expect(acquired).toBe(1);
  });

  it('row 服務拋（例如 command 不是絕對路徑）：這一列連不上，不碰宿主', async () => {
    const host = fakeHost();
    const { registry } = await mounted({
      [MCP_HOST_ROW_SERVICE]: () => {
        throw new Error('stdio 的 command 要是絕對路徑');
      },
      [MCP_HOST_BRIDGE_SERVICE]: host.caller,
    });
    expect(registry.tools.resolve('mcp__srv__echo')).toBeUndefined();
    expect(host.seen).toEqual([]);
  });

  it('收掉這條 thread 只放掉綁定：不起新的一代、不向宿主再 open、不走掉線的通報', async () => {
    const host = fakeHost();
    const { registry, dispose } = await mounted(
      {
        [MCP_HOST_ROW_SERVICE]: (config: { serverName: string }) => ({
          serverName: config.serverName,
          connection: { transport: 'http', url: 'x' },
        }),
        [MCP_HOST_BRIDGE_SERVICE]: host.caller,
      },
      { ...options, reconnect: { initialDelayMs: 5, maxDelayMs: 5 } },
    );
    expect(registry.tools.resolve('mcp__srv__echo')).toBeDefined();
    await dispose();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(host.seen.map((item) => item.method)).toEqual(['open']);
  });
});

/** 每一次 `open` 照順序回什麼：丟錯、宿主的清單文件，或一直不回。 */
type Answer = { code: string } | { tools?: string[]; [key: string]: unknown } | 'never';

function lateHost(...answers: Answer[]) {
  const opens: { aborted: () => boolean; server: unknown }[] = [];
  const caller: HostCaller = {
    lateMount: true,
    onReady: () => () => undefined,
    call: (_service, method, payload, { signal, onChunk, onId } = {}) => {
      if (method === 'call') {
        const { chunks, summary } = chunked(
          JSON.stringify({ contents: [{ uri: 'x://y', text: '資源內容' }] }),
        );
        for (const chunk of chunks) onChunk?.(chunk);
        return Promise.resolve(summary);
      }
      const answer = answers[opens.length] ?? { warning: '還是不行' };
      const { server } = payload as { server: unknown };
      opens.push({ aborted: () => signal?.aborted === true, server });
      onId?.(opens.length);
      if (answer !== 'never') {
        if ('code' in answer)
          return Promise.reject(Object.assign(new Error('原因'), { code: answer.code }));
        const { chunks, summary } = chunked(
          JSON.stringify({
            instructions: '',
            warning: null,
            ...answer,
            tools: (answer.tools ?? []).map((name) => ({
              name,
              inputSchema: { type: 'object', properties: {} },
            })),
          }),
        );
        for (const chunk of chunks) onChunk?.(chunk);
        onChunk?.({ ready: summary });
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('取消了')));
      });
    },
  };
  return { caller, opens };
}

async function late(
  host: ReturnType<typeof lateHost>,
  row: McpPluginOptions = options,
  services: Record<string, unknown> = {},
) {
  const { registry, dispose } = await mounted(
    {
      [MCP_HOST_ROW_SERVICE]: ({ serverName }: { serverName: string }) => ({ serverName }),
      [MCP_HOST_BRIDGE_SERVICE]: host.caller,
      ...services,
    },
    row,
  );
  const rounds = registry.middleware
    .list()
    .flatMap(({ value }) => (value.middleware === undefined ? [] : [value.middleware]))
    .filter(({ name }) => name === 'mcp-server-state') as unknown as {
    beforeAgent: (state: unknown, runtime: unknown) => Promise<unknown>;
  }[];
  const prompt = (): string => {
    const text = registry.prompt.sections()[0]!.text;
    return typeof text === 'function'
      ? text({ agent: { kind: 'root' }, call: undefined, tools: [] })
      : text;
  };
  return { registry, dispose, rounds, prompt, round: () => rounds[0]!.beforeAgent({}, {}) };
}

describe('per-thread：掛載時沒連上的那一台', () => {
  // 過了「掛載時才剛試過」的那一段，每一輪都會再試。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['宿主說沒連上', { warning: '連不上' }, 'not connected'],
    ['宿主不在', { code: 'host_unavailable' }, 'not connected'],
    ['停用中', { warning: '停用', hidden: true }, 'currently unavailable'],
    ['宿主不收這一列', { code: 'bad_payload' }, 'currently unavailable'],
    ['沒有宿主', { code: 'host_absent' }, 'currently unavailable'],
  ] as const)('%s：提示詞的狀態，之後照樣再試', async (_label, answer, said) => {
    const host = lateHost(answer, { tools: ['echo'] });
    const { prompt, round, rounds } = await late(host);
    expect(rounds).toHaveLength(1);
    expect(prompt()).toContain(`- "srv": ${said}`);
    vi.advanceTimersByTime(2_000);
    await round();
    expect(host.opens).toHaveLength(2);
    expect(prompt()).not.toContain('cannot be used now');
  });

  it('宿主連上了、這一側收不了（使用說明超過上限）；或本地就包不起來：目前不能用，不再試', async () => {
    const host = lateHost({ tools: ['echo'], instructions: '長'.repeat(100) });
    const long = await late(host, { ...options, maxInstructionBytes: 50 });
    expect(host.opens.map(({ aborted }) => aborted())).toEqual([true]);
    const local = lateHost();
    const { connection: _http, ...rest } = options;
    const wrapped = await late(local, {
      ...rest,
      connection: { transport: 'stdio', command: 'x', sandbox: {} },
    });
    for (const { prompt, round } of [long, wrapped]) {
      vi.advanceTimersByTime(2_000);
      await round();
      expect(prompt()).toContain('- "srv": currently unavailable');
    }
    expect([host.opens.length, local.opens.length]).toEqual([1, 0]);
  });

  it('再試時收不了的那一種也不再試', async () => {
    const host = lateHost(
      { warning: '連不上' },
      { tools: ['echo'], instructions: '長'.repeat(100) },
    );
    const { prompt, round } = await late(host, { ...options, maxInstructionBytes: 50 });
    vi.advanceTimersByTime(2_000);
    await round();
    await round();
    expect(host.opens).toHaveLength(2);
    expect(prompt()).toContain('- "srv": currently unavailable');
  });

  it('憑證每次再試都重新解：找不到的補上、值換過的用新的；找不到的那幾次不碰宿主', async () => {
    const host = lateHost({ warning: '401' }, { warning: '401' }, { tools: ['echo'] });
    const values: (string | undefined)[] = [undefined, undefined, '舊值', '舊值', '新值'];
    let resolved = 0;
    const { prompt, round } = await late(
      host,
      {
        ...options,
        connection: {
          transport: 'http',
          url: 'https://mcp.example.test/mcp',
          headers: { 'X-Token': { credential: 'CRM' } },
        },
      },
      {
        [MCP_CREDENTIALS_SERVICE]: { resolve: () => values[resolved++] },
        [MCP_HOST_ROW_SERVICE]: (_config: unknown, credentials: Map<string, string>) => ({
          token: credentials.get('CRM'),
        }),
      },
    );
    expect(prompt()).toContain('- "srv": not connected');
    vi.advanceTimersByTime(2_000);
    for (let index = 0; index < 4; index += 1) await round();
    expect(host.opens.map(({ server }) => server)).toEqual(
      ['舊值', '舊值', '新值'].map((token) => ({ token })),
    );
    expect(prompt()).not.toContain('cannot be used now');
  });

  it('stdio 的 env 引用的憑證找不到，之後也再試', async () => {
    const host = lateHost({ tools: ['echo'] });
    const file: { value?: string } = {};
    const { connection: _http, ...rest } = options;
    const { prompt, round } = await late(
      host,
      {
        ...rest,
        connection: { transport: 'stdio', command: 'x', env: { TOKEN: { credential: 'CRM' } } },
      },
      { [MCP_CREDENTIALS_SERVICE]: { resolve: () => file.value } },
    );
    expect(prompt()).toContain('- "srv": not connected');
    file.value = '剛補上的值';
    vi.advanceTimersByTime(2_000);
    await round();
    expect(host.opens).toHaveLength(1);
    expect(prompt()).not.toContain('cannot be used now');
  });

  it('掛載時解得出來、server 不收的值：換過之後用新的', async () => {
    const host = lateHost({ warning: '401' }, { tools: ['echo'] });
    let value = '舊值';
    const { prompt, round } = await late(
      host,
      {
        ...options,
        connection: {
          transport: 'http',
          url: 'https://mcp.example.test/mcp',
          headers: { 'X-Token': { credential: 'CRM' } },
        },
      },
      {
        [MCP_CREDENTIALS_SERVICE]: { resolve: () => value },
        [MCP_HOST_ROW_SERVICE]: (_config: unknown, credentials: Map<string, string>) => ({
          token: credentials.get('CRM'),
        }),
      },
    );
    expect(prompt()).toContain('- "srv": not connected');
    value = '新值';
    vi.advanceTimersByTime(2_000);
    await round();
    expect(host.opens.map(({ server }) => server)).toEqual([{ token: '舊值' }, { token: '新值' }]);
  });

  it('不是憑證引用的問題（宿主列造不出來、授權直接寫成字串而太短）：目前不能用，不再試', async () => {
    const connection = { transport: 'http', url: 'https://mcp.example.test/mcp' } as const;
    const refuse = () => {
      throw new Error('造不出來');
    };
    for (const [row, services] of [
      [options, { [MCP_HOST_ROW_SERVICE]: refuse }],
      [{ ...options, connection: { ...connection, headers: { Authorization: 'x' } } }, {}],
    ] as const) {
      const host = lateHost();
      const { prompt, round } = await late(host, row, services);
      vi.advanceTimersByTime(2_000);
      await round();
      expect(prompt()).toContain('- "srv": currently unavailable');
      expect(host.opens).toEqual([]);
    }
  });

  it('連上之後才掛不起來的那一列（資源工具撞名）：從每輪開頭的名單上拿掉', async () => {
    const added = vi.spyOn(McpRounds.prototype, 'add');
    const squatter = {
      plugin: {
        name: 'squatter',
        apply: (registry: PluginRegistry) => {
          registry.tools.register(
            tool(() => '', { name: 'read_mcp_resource', description: 'd', schema: z.object({}) }),
          );
        },
      },
    };
    await expect(
      loadPlugins([
        createHostServicesPlugin({
          [MCP_HOST_ROW_SERVICE]: ({ serverName }: { serverName: string }) => ({ serverName }),
          [MCP_HOST_BRIDGE_SERVICE]: lateHost({ tools: ['echo'] }).caller,
        } as never),
        squatter,
        mcpEntry({ ...options, failOnStartupError: true }),
      ]),
    ).rejects.toThrow('read_mcp_resource');
    const rounds = added.mock.contexts[0] as McpRounds | undefined;
    added.mockRestore();
    expect(rounds?.gateRules().rules).toEqual([]);
  });

  it('幾台都沒連上：每條 thread 只掛一位核准閘門', async () => {
    const row = (serverName: string) =>
      mcpEntry({ ...options, serverName, approval: { default: 'ask' } });
    const { registry, dispose } = await loadPlugins([
      createHostServicesPlugin({
        [MCP_HOST_ROW_SERVICE]: ({ serverName }: { serverName: string }) => ({ serverName }),
        [MCP_HOST_BRIDGE_SERVICE]: lateHost().caller,
      } as never),
      row('a'),
      row('b'),
    ]);
    cleanup.push(dispose);
    expect(registry.approvals.listeners()).toHaveLength(1);
  });

  it('掛載當下就登記核准規則；default: allow 與不會再試的不登記', async () => {
    const rules = async (answer: Answer, approval: McpPluginOptions['approval']) =>
      (await late(lateHost(answer), { ...options, approval })).registry.approvals.listeners()
        .length;
    expect(await rules({ warning: 'x' }, { default: 'ask' })).toBe(1);
    expect(await rules({ warning: 'x' }, { default: 'allow' })).toBe(0);
    expect(await rules({ instructions: '長'.repeat(20_000) }, { default: 'ask' })).toBe(0);
  });

  it('標了 repeatable 照樣問：還沒連上與補上工具之後都是', async () => {
    const { registry, round, prompt } = await late(
      lateHost({ warning: 'x' }, { tools: ['echo'] }),
      {
        ...options,
        approval: { default: 'ask' },
        repeatable: ['echo'],
      },
    );
    const [gate] = registry.approvals.listeners();
    const decided = async () =>
      (
        await gate!.value({ name: 'mcp__srv__echo', args: {}, callId: 'c' }, () =>
          Promise.resolve({ kind: 'allow' }),
        )
      ).kind;
    expect(await decided()).toBe('ask');
    vi.advanceTimersByTime(2_000);
    await round();
    expect(prompt()).not.toContain('cannot be used now');
    expect(await decided()).toBe('ask');
  });

  it('對話關掉：進行中的 open 中止，之後不再開；一開始就停了的不送', async () => {
    const host = lateHost({ warning: 'x' }, 'never');
    const { round, dispose } = await late(host);
    vi.advanceTimersByTime(2_000);
    const pending = round();
    await vi.waitFor(() => expect(host.opens).toHaveLength(2));
    await dispose();
    await pending;
    expect(host.opens[1]!.aborted()).toBe(true);
    const never = lateHost();
    await expect(
      HostMcpClient.open(never.caller, {
        server: { serverName: 'x' },
        elicitation: false,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();
    expect(never.opens).toHaveLength(0);
  });

  it('門面沒標 lateMount（CLI、single）：沒有這一位，提示詞不寫狀態，也不再試', async () => {
    const host = lateHost({ warning: 'x' });
    const { lateMount: _late, ...caller } = host.caller;
    const { rounds, prompt } = await late({ ...host, caller });
    expect(rounds).toEqual([]);
    expect(prompt()).not.toContain('cannot be used now');
  });

  it('再試失敗：原因變了才記一次，關掉對話中止的不記', async () => {
    const host = lateHost({ warning: '甲' }, { warning: '甲' }, { warning: '乙' }, 'never');
    const { registry, round, dispose } = await late(host);
    const said: string[] = [];
    registry.logger.exporter({ export: ({ message }) => void said.push(message) });
    vi.advanceTimersByTime(2_000);
    await round();
    expect(said).toEqual([]);
    await round();
    expect(said).toEqual([expect.stringContaining('乙')]);
    const last = round();
    await vi.waitFor(() => expect(host.opens).toHaveLength(4));
    await dispose();
    await last;
    expect(said).toHaveLength(1);
  });

  it('掛載時就連上的：宿主推藏，到下一輪開頭才從清單拿掉', async () => {
    const host = fakeHost();
    const { registry, round, prompt } = await late({
      ...lateHost(),
      caller: { ...host.caller, lateMount: true },
    });
    await round();
    host.push({ state: { hidden: true } });
    expect(visible(registry)).toEqual(['mcp__srv__echo', 'read_file']);
    expect(prompt()).not.toContain('cannot be used now');
    await round();
    expect(visible(registry)).toEqual(['read_file']);
    expect(prompt()).toContain('- "srv": currently unavailable');
  });

  it('failOnStartupError: true 照舊讓這一列掛不上', async () => {
    await expect(
      late(lateHost({ warning: '連不上' }), { ...options, failOnStartupError: true }),
    ).rejects.toThrow('連不上');
  });

  it('造不出宿主列又寫了 failOnStartupError: true：拋的是連不上，裡面是原來那個錯', async () => {
    const original = new Error('造不出來');
    const refuse = () => {
      throw original;
    };
    const failing = late(
      lateHost(),
      { ...options, failOnStartupError: true },
      { [MCP_HOST_ROW_SERVICE]: refuse },
    );
    const thrown: unknown = await failing.catch((error: unknown) => error);
    const chain: unknown[] = [];
    for (let at = thrown; at instanceof Error; at = at.cause) chain.push(at);
    const outer = chain.findIndex((error) => error instanceof McpUnreachableError);
    expect(outer).toBeGreaterThanOrEqual(0);
    expect(chain[outer + 1]).toBe(original);
  });

  it('資源工具：還沒連上時回連不上，補上之後問得到', async () => {
    const { registry, round } = await late(lateHost({ warning: '連不上' }, { tools: ['echo'] }));
    const read = registry.tools.resolve('read_mcp_resource')!.value;
    const ask = async () =>
      JSON.stringify(
        await read.invoke({
          type: 'tool_call',
          id: 'c',
          name: 'read_mcp_resource',
          args: { server: 'srv', uri: 'x://y' },
        }),
      );
    const down = await ask();
    expect(down).toContain('「srv」目前連不上');
    vi.advanceTimersByTime(2_000);
    await round();
    expect(await ask()).toContain('資源內容');
  });

  /** 直接掛一列到假的 thread：回警告、登記了幾位閘門，與收掉它的方法。 */
  const mountOn = async (shared: object, caller: HostCaller) => {
    const disposers: (() => unknown)[] = [];
    const warnings: string[] = [];
    let gates = 0;
    const noop = () => () => undefined;
    const thread = {
      shared,
      logger: { warn: (message: string) => void warnings.push(message) },
      services: {
        get: (name: string) => (name === MCP_HOST_BRIDGE_SERVICE ? caller : undefined),
      },
      register: noop,
      section: noop,
      admit: noop,
      round: noop,
      gateRules: () => {
        gates += 1;
        return () => undefined;
      },
      onDispose: (dispose: () => unknown) => void disposers.push(dispose),
    } as unknown as ToolThread;
    const row = { ...options, approval: { default: 'ask' } };
    const forThread = () => Promise.resolve(({ serverName }: McpConfig) => ({ serverName }));
    await mountServer(thread, mcpConfigSchema.parse(row), {
      [MCP_HOST_ROW_SERVICE]: { forThread },
    } as never);
    const dispose = async (): Promise<void> => {
      for (const each of disposers.reverse()) await each();
    };
    return { warnings, gates, dispose };
  };

  it('掛上的列收掉之後再掛一次：閘門重新登記，不留著上一次的記號', async () => {
    const shared = {};
    for (let index = 0; index < 2; index += 1) {
      const { gates, dispose } = await mountOn(shared, lateHost().caller);
      expect(gates).toBe(1);
      await dispose();
    }
  });

  it('警告只在會再試的地方說會再試', async () => {
    const { lateMount: _late, ...caller } = lateHost().caller;
    const [late, once] = [await mountOn({}, lateHost().caller), await mountOn({}, caller)];
    expect(late.warnings.join()).toContain('使用者每次提問會再試');
    expect(once.warnings.join()).toContain('這一次沒有它的工具');
  });
});
