/**
 * 選路：有宿主的 row 服務與門面，這條 thread 的 MCP 連線走宿主，不用連線池、也不自己連。
 * 宿主是假的：`open` 回清單與 `ready`，`call` 回固定結果；量的是外掛送了什麼、模型叫工具拿到什麼。
 */

import {
  CHANNEL_SERVICE,
  createHostServicesPlugin,
  createSessionRunner,
  SessionRegistry,
} from '@nexus/core';
import type {
  InternalPluginRegistry,
  PluginRegistry,
  SessionAddress,
  SessionLog,
} from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';

import { MCP_HOST_BRIDGE_SERVICE, MCP_HOST_ROW_SERVICE, MCP_POOL_SERVICE } from './index.js';
import type { McpHostRowBuilder, McpPluginOptions } from './index.js';
import type { HostCaller, HostCallOptionsLike } from './host-pool.js';
import { loadPlugins, mcpEntry } from './load-with-adapter.js';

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

function fakeHost() {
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

describe('放棄之後使用者送出下一句（#4603）', () => {
  /** `open` 的次數數得到；宿主推藏走第一次 `open` 的塊。 */
  async function thread(
    seed: (log: SessionLog) => void = () => undefined,
    hiddenFromStart = false,
  ) {
    let opens = 0;
    let push: ((chunk: unknown) => void) | undefined;
    let held: (() => void) | undefined;
    let holding = false;
    const caller: HostCaller = {
      call(_service, _method, _payload, callOptions: HostCallOptionsLike = {}) {
        callOptions.onId?.(7);
        opens += 1;
        push ??= callOptions.onChunk;
        const { chunks, summary } = chunked(
          JSON.stringify({
            tools: [],
            instructions: '',
            warning: null,
            hidden: hiddenFromStart || opens > 1,
          }),
        );
        const ready = (): void => {
          for (const chunk of chunks) callOptions.onChunk?.(chunk);
          callOptions.onChunk?.({ ready: summary });
        };
        if (holding) held = ready;
        else ready();
        return new Promise(() => undefined);
      },
      onReady: () => () => undefined,
    };
    const { registry } = await mounted({
      [MCP_HOST_ROW_SERVICE]: (config: { serverName: string }) => ({
        serverName: config.serverName,
      }),
      [MCP_HOST_BRIDGE_SERVICE]: caller,
    });
    const sessions = new SessionRegistry('root');
    seed(sessions.root);
    const address: SessionAddress = { kind: 'subagent', runId: 'child' };
    const child = sessions.open(address);
    for (const [who, log] of [
      [{ kind: 'root' }, sessions.root],
      [address, child],
    ] as const) {
      createSessionRunner({
        address: who,
        log,
        rootLog: sessions.root,
        installers: registry.sessions.installers(),
        warn: (message) => {
          throw new Error(message);
        },
      });
    }
    return {
      root: sessions.root,
      child,
      giveUp: () => push?.({ state: { hidden: true } }),
      opens: () => opens,
      /** 之後的 `open` 不回 `ready`，等 `release`。 */
      hold: () => {
        holding = true;
      },
      release: () => held?.(),
      step: (signal: AbortSignal = new AbortController().signal) =>
        (registry as InternalPluginRegistry).dispatch.waterfall(
          'agent/pre-step',
          { threadId: 'root', step: 0, signal },
          async () => ({ kind: 'continue' }),
        ),
    };
  }

  const said = (log: SessionLog): void => {
    log.append('turn/start', { kind: 'message', text: '再試一次' });
  };

  it('藏著時送一句：叫模型之前向宿主再取用一次，同一輪之後的步驟不再取用', async () => {
    const host = await thread();
    host.giveUp();
    await host.step();
    expect(host.opens()).toBe(1);
    said(host.root);
    // 送出當下就開始，好幾台因此一起等。
    expect(host.opens()).toBe(2);
    await host.step();
    await host.step();
    expect(host.opens()).toBe(2);
    // 下一句再試一輪。
    said(host.root);
    await host.step();
    expect(host.opens()).toBe(3);
  });

  it('取用落定之前不叫模型', async () => {
    const host = await thread();
    host.giveUp();
    host.hold();
    said(host.root);
    let stepped = false;
    const step = host.step().then(() => {
      stepped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect([host.opens(), stepped]).toEqual([2, false]);
    host.release();
    await step;
    expect(stepped).toBe(true);
  });

  it('插話送進佇列時還沒藏、被領走時藏了：領走那一刻取用', async () => {
    const host = await thread();
    host.root.append('inbox/spliced', {
      target: 'next-step',
      start: 0,
      inserted: [{ id: 'a', text: '再試一次', source: { kind: 'user' } }],
    } as never);
    expect(host.opens()).toBe(1);
    host.giveUp();
    host.root.append('user/message', {
      message: { type: 'human', data: { content: '再試一次', id: 'a' } },
      source: { kind: 'user' },
    } as never);
    expect(host.opens()).toBe(2);
  });

  it('接上之前就在日誌裡的句子：就算工具正藏著也不取用', async () => {
    const host = await thread(said, true);
    expect(host.opens()).toBe(1);
  });

  it('一句插話進佇列、被領走各出現一次，只取用一次', async () => {
    const host = await thread();
    host.giveUp();
    const steer = (id: string): void => {
      host.root.append('inbox/spliced', {
        target: 'next-step',
        start: 0,
        inserted: [{ id, text: '再試一次', source: { kind: 'user' } }],
      } as never);
    };
    const taken = (id: string): void => {
      host.root.append('user/message', {
        message: { type: 'human', data: { content: '再試一次', id } },
        source: { kind: 'user' },
      } as never);
    };
    steer('a');
    await host.step();
    taken('a');
    expect(host.opens()).toBe(2);
    steer('b');
    expect(host.opens()).toBe(3);
  });

  it('那一輪中止就不等取用', async () => {
    const host = await thread();
    host.giveUp();
    host.hold();
    said(host.root);
    const abort = new AbortController();
    let stepped = false;
    const step = host.step(abort.signal).then(() => {
      stepped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(stepped).toBe(false);
    abort.abort();
    await step;
  });

  it('插話：送進佇列當下就取用，不等叫模型之前', async () => {
    const host = await thread();
    host.giveUp();
    host.root.append('inbox/spliced', {
      target: 'next-step',
      start: 0,
      inserted: [{ id: 'a', text: '再試一次', source: { kind: 'user' } }],
    } as never);
    expect(host.opens()).toBe(2);
  });

  it('插話：送出時還沒藏、領走時藏了，領走那一刻取用', async () => {
    const host = await thread();
    host.giveUp();
    host.root.append('user/message', {
      message: { type: 'human', data: { content: '再試一次' } },
      source: { kind: 'user' },
    } as never);
    expect(host.opens()).toBe(2);
  });

  it('不是人送的插話與排隊：不取用', async () => {
    const host = await thread();
    host.giveUp();
    host.root.append('inbox/spliced', {
      target: 'next-step',
      start: 0,
      inserted: [{ id: 'a', text: '結算', source: { kind: 'subagent-settled' } }],
    } as never);
    host.root.append('inbox/spliced', {
      target: 'next-turn',
      start: 0,
      inserted: [{ id: 'b', text: '排著', source: { kind: 'user' } }],
    } as never);
    host.root.append('inbox/spliced', { target: 'next-step', start: 0, removedCount: 1 } as never);
    host.root.append('user/message', {
      message: { type: 'human', data: { content: '提醒' } },
      source: { kind: 'plugin' },
    } as never);
    await host.step();
    expect(host.opens()).toBe(1);
  });

  it('沒藏著時送一句：不取用', async () => {
    const host = await thread();
    said(host.root);
    await host.step();
    expect(host.opens()).toBe(1);
  });

  it('不是人送的輪、子代理日誌上的、接上之前就在日誌裡的：不取用', async () => {
    const host = await thread(said);
    host.giveUp();
    await host.step();
    host.root.append('turn/start', { kind: 'goal', text: '續行' } as never);
    host.root.append('turn/end', {} as never);
    said(host.child);
    await host.step();
    expect(host.opens()).toBe(1);
  });
});
