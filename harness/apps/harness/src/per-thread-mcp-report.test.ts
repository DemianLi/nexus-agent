import type { HostClient } from '@nexus/host-bridge';
import { describe, expect, it, vi } from 'vitest';

import type { LoadedPluginConfig } from './plugin-config.js';
import { mcpReportLines, startMcpHostReport } from './per-thread-mcp-report.js';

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
