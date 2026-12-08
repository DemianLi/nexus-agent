import { HostCallError } from '@nexus/host-bridge';
import type { HostBridge, HostClient } from '@nexus/host-bridge';
import { HostMcpClient } from '@nexus/plugin-mcp';
import { describe, expect, it, vi } from 'vitest';

import type { LoadedPluginConfig } from './plugin-config.js';
import {
  compositionProbeBridge,
  mcpReportLines,
  startCompositionMcpReport,
  startMcpHostReport,
} from './per-thread-mcp-report.js';
import type { McpProbeOutcome } from './supervisor-protocol.js';

function fakeHost() {
  const listeners: (() => void)[] = [];
  const host = {
    state: 'connecting' as 'connecting' | 'ready',
    closed: 0,
    onEvent: () => () => {},
    onReady(listener: () => void) {
      listeners.push(listener);
      return () => {};
    },
    close() {
      host.closed += 1;
    },
    ready() {
      host.state = 'ready';
      for (const listener of listeners) listener();
    },
  };
  return host;
}

function started(probe: () => Promise<readonly string[]>, token: string | null = 'token') {
  const host = fakeHost();
  const warn = vi.fn<(line: string) => void>();
  const probeSpy = vi.fn(probe);
  const report = startMcpHostReport({
    token: token ?? undefined,
    hostSocket: '/nonexistent/host.sock',
    warn,
    probe: probeSpy,
    connect: (handle) => {
      handle.attach(host as unknown as HostClient);
      return host;
    },
  });
  return { host, warn, probe: probeSpy, report };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('startMcpHostReport', () => {
  it('宿主就緒之前不組；就緒後組一次、每行印一次、關掉宿主連線', async () => {
    const { host, warn, probe, report } = started(() => Promise.resolve(['第一行', '第二行']));
    await tick();
    expect(probe).not.toHaveBeenCalled();
    host.ready();
    await report.done;
    expect(probe).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([['第一行'], ['第二行']]);
    expect(host.closed).toBe(1);
  });

  it('不擋起動：宿主一直不就緒時照樣回來，收尾放掉、一行都不印', async () => {
    const { warn, probe, report } = started(() => Promise.resolve(['不該印']));
    await report.close();
    await report.done;
    expect(probe).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('組到一半收尾：之後回來的行不印', async () => {
    let finish: (lines: readonly string[]) => void = () => {};
    const { host, warn, report } = started(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    host.ready();
    await tick();
    const closing = report.close();
    finish(['太晚了']);
    await closing;
    expect(warn).not.toHaveBeenCalled();
  });

  it('組的時候拋：記一行原因', async () => {
    const { host, warn, report } = started(() => Promise.reject(new Error('組不起來')));
    host.ready();
    await report.done;
    expect(warn.mock.calls).toEqual([['[MCP] 起動後經宿主試連 MCP server 失敗：組不起來']]);
  });

  it('組的時候拋的不是 Error：照字串記一行', async () => {
    const { host, warn, report } = started(() => Promise.reject('宿主斷了'));
    host.ready();
    await report.done;
    expect(warn.mock.calls).toEqual([['[MCP] 起動後經宿主試連 MCP server 失敗：宿主斷了']]);
  });

  it('收尾之後才拋：不印', async () => {
    let fail: (error: Error) => void = () => {};
    const { host, warn, report } = started(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    host.ready();
    await tick();
    const closing = report.close();
    fail(new Error('太晚了'));
    await closing;
    expect(warn).not.toHaveBeenCalled();
  });

  it('close 第一次關宿主連線，第二次什麼都不做', async () => {
    const { host, report } = started(() => Promise.resolve([]));
    await report.close();
    expect(host.closed).toBe(1);
    await report.close();
    expect(host.closed).toBe(1);
  });

  it('連線沒建起來（connect 回 undefined）：收尾照樣落定、不組不印', async () => {
    const warn = vi.fn<(line: string) => void>();
    const probe = vi.fn(() => Promise.resolve(['不該印']));
    const report = startMcpHostReport({
      token: 'token',
      hostSocket: '/nonexistent/host.sock',
      warn,
      probe,
      connect: () => undefined,
    });
    await report.close();
    await report.done;
    expect(probe).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('沒拿到 token：記一行、不連也不組', async () => {
    const { warn, probe, report } = started(() => Promise.resolve(['不該印']), null);
    await report.done;
    expect(probe).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ['[MCP] 沒拿到連宿主的 token，起動時不報連不上的 MCP server'],
    ]);
  });
});

describe('mcpReportLines', () => {
  const mcpEntry = {} as never;
  const otherEntry = {} as never;
  const loaded = {
    rows: new Map([
      [mcpEntry, { id: 'mcp-down', module: '@nexus/plugin-mcp' }],
      [otherEntry, { id: 'todo', module: '@nexus/plugin-todo' }],
    ]),
  } as unknown as Pick<LoadedPluginConfig, 'rows'>;

  it('只留 MCP 列的警告，排版同 single 的那一段', () => {
    const lines = mcpReportLines(loaded, {
      warnings: [
        { origin: { id: 'todo' }, message: '起動前印過了' },
        { origin: { id: 'mcp-down' }, message: '連不上' },
      ] as never,
      dropped: [],
    });
    expect(lines).toEqual([
      '警告：1 則外掛掛上時交出的話：',
      '  mcp-down（@nexus/plugin-mcp）：連不上',
    ]);
  });

  it('只留 MCP 列掉的那一列；沒有 MCP 的話就是空的', () => {
    const lines = mcpReportLines(loaded, {
      warnings: [],
      dropped: [
        { entry: otherEntry, drop: { origin: { id: 'todo' }, stage: 'apply', message: '別的' } },
        { entry: mcpEntry, drop: { origin: { id: 'mcp-down' }, stage: 'apply', message: '拋了' } },
      ] as never,
    });
    expect(lines[0]).toBe('警告：1 列沒有掛上，其餘照樣起來：');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('mcp-down');
    expect(lines[1]).toContain('拋了');
    expect(
      mcpReportLines(loaded, {
        warnings: [{ origin: { id: 'todo' }, message: '別的' }] as never,
        dropped: [],
      }),
    ).toEqual([]);
  });
});

/** 經組合行程代開的門面，交給插件真的那一層（`HostMcpClient`）開：它丟的錯就是那一列警告裡的原因。 */
async function openThrough(outcome: McpProbeOutcome): Promise<unknown> {
  const asked: string[] = [];
  const bridge = compositionProbeBridge((name) => {
    asked.push(name);
    return Promise.resolve(outcome);
  });
  try {
    const client = await HostMcpClient.open(bridge, {
      server: { serverName: 'docs', connection: { transport: 'http', url: 'http://x' } },
      elicitation: false,
    });
    await client.close();
    return 'opened';
  } catch (error) {
    return error;
  } finally {
    expect(asked).toEqual(['docs']);
  }
}

describe('compositionProbeBridge', () => {
  it('只送名字；連得上：照宿主的形狀交空清單與 ready，開得成', async () => {
    expect(await openThrough({ kind: 'ready' })).toBe('opened');
  });

  it('清單帶 warning：插件丟的錯就是宿主那句', async () => {
    const error = await openThrough({
      kind: 'warning',
      message: 'MCP 伺服器 "docs" 連不上：refused',
    });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('MCP 伺服器 "docs" 連不上：refused');
  });

  it('宿主回錯：以同一個錯誤碼與那句話丟 HostCallError，跟直接叫宿主時一樣', async () => {
    const error = await openThrough({
      kind: 'failed',
      code: 'service_error',
      message: 'servers.docs 不能用',
    });
    expect(error).toBeInstanceOf(HostCallError);
    expect(error).toMatchObject({ code: 'service_error', message: 'servers.docs 不能用' });
  });

  it('不是 mcp/client 的 open，或沒帶 serverName：不問組合行程', async () => {
    const ask = vi.fn<(name: string, signal: AbortSignal) => Promise<McpProbeOutcome>>();
    const bridge = compositionProbeBridge(ask);
    await expect(bridge.call('mcp/client', 'call', {})).rejects.toMatchObject({
      code: 'host_absent',
    });
    await expect(bridge.call('fs', 'open', {})).rejects.toMatchObject({ code: 'host_absent' });
    await expect(bridge.call('mcp/client', 'open', { server: {} })).rejects.toMatchObject({
      code: 'bad_payload',
    });
    await expect(bridge.call('mcp/client', 'open', null)).rejects.toMatchObject({
      code: 'bad_payload',
    });
    expect(ask).not.toHaveBeenCalled();
  });

  it('ready 之後掛著，呼叫端取消才收尾；已經取消的當場收尾', async () => {
    const bridge = compositionProbeBridge(() => Promise.resolve({ kind: 'ready' }));
    const chunks: unknown[] = [];
    const controller = new AbortController();
    let settled = false;
    const call = bridge
      .call(
        'mcp/client',
        'open',
        { server: { serverName: 'docs' } },
        {
          signal: controller.signal,
          onChunk: (chunk) => chunks.push(chunk),
        },
      )
      .catch((error: unknown) => {
        settled = true;
        throw error;
      });
    await tick();
    expect(chunks).toHaveLength(2);
    expect(settled).toBe(false);
    controller.abort();
    await expect(call).rejects.toMatchObject({ code: 'cancelled' });

    const gone = new AbortController();
    gone.abort();
    await expect(
      bridge.call(
        'mcp/client',
        'open',
        { server: { serverName: 'docs' } },
        { signal: gone.signal },
      ),
    ).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('沒給 signal 也開得成（掛著）', async () => {
    const bridge = compositionProbeBridge(() => Promise.resolve({ kind: 'ready' }));
    let settled = false;
    void bridge.call('mcp/client', 'open', { server: { serverName: 'docs' } }).finally(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false);
  });
});

describe('startCompositionMcpReport', () => {
  const asking = (outcome: Promise<McpProbeOutcome>) =>
    vi.fn<(name: string, signal: AbortSignal) => Promise<McpProbeOutcome>>(() => outcome);

  it('組一次、每行印一次；門面問的是傳進來的 ask', async () => {
    const ask = asking(Promise.resolve({ kind: 'ready' }));
    const warn = vi.fn<(line: string) => void>();
    const probe = vi.fn(async (bridge: HostBridge) => {
      await bridge
        .call(
          'mcp/client',
          'open',
          { server: { serverName: 'docs' } },
          {
            signal: AbortSignal.abort(),
          },
        )
        .catch(() => {});
      return ['第一行', '第二行'];
    });
    const report = startCompositionMcpReport({ ask, warn, probe });
    await report.done;
    expect(probe).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls.map(([name]) => name)).toEqual(['docs']);
    expect(warn.mock.calls).toEqual([['第一行'], ['第二行']]);
  });

  it('不擋起動：組合行程一直沒回時照樣回來；收尾中止還在等的那一次，一行都不印', async () => {
    let signal: AbortSignal | undefined;
    const ask = vi.fn((_name: string, given: AbortSignal) => {
      signal = given;
      return new Promise<McpProbeOutcome>((_resolve, reject) => {
        given.addEventListener('abort', () => {
          reject(given.reason as Error);
        });
      });
    });
    const warn = vi.fn<(line: string) => void>();
    const report = startCompositionMcpReport({
      ask,
      warn,
      probe: async (bridge) => {
        await bridge.call(
          'mcp/client',
          'open',
          { server: { serverName: 'docs' } },
          {
            signal: new AbortController().signal,
          },
        );
        return ['不該印'];
      },
    });
    await tick();
    expect(signal?.aborted).toBe(false);
    await report.close();
    expect(signal?.aborted).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    await report.close();
  });

  it('組的時候拋：記一行原因；不是 Error 照字串記', async () => {
    const warn = vi.fn<(line: string) => void>();
    await startCompositionMcpReport({
      ask: asking(Promise.resolve({ kind: 'ready' })),
      warn,
      probe: () => Promise.reject(new Error('組不起來')),
    }).done;
    await startCompositionMcpReport({
      ask: asking(Promise.resolve({ kind: 'ready' })),
      warn,
      probe: () => Promise.reject('字串'),
    }).done;
    expect(warn.mock.calls).toEqual([
      ['[MCP] 起動後經組合行程試連 MCP server 失敗：組不起來'],
      ['[MCP] 起動後經組合行程試連 MCP server 失敗：字串'],
    ]);
  });

  it('收尾之後才回來的行不印、才拋的錯也不記', async () => {
    const warn = vi.fn<(line: string) => void>();
    let finish: ((lines: readonly string[]) => void) | undefined;
    const report = startCompositionMcpReport({
      ask: asking(Promise.resolve({ kind: 'ready' })),
      warn,
      probe: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const closing = report.close();
    finish?.(['不該印']);
    await closing;
    let fail: ((error: Error) => void) | undefined;
    const late = startCompositionMcpReport({
      ask: asking(Promise.resolve({ kind: 'ready' })),
      warn,
      probe: () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    });
    const lateClosing = late.close();
    fail?.(new Error('不該記'));
    await lateClosing;
    expect(warn).not.toHaveBeenCalled();
  });
});
