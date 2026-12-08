import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PluginEntry } from '@nexus/core';
import { createHostBridge, type HostClient } from '@nexus/host-bridge';
import { describe, expect, it, vi } from 'vitest';

import { entryApprovalChannel } from './assembly-host.js';
import { createCordisRoot } from './cordis-root.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { TRIAL_HOST_BRIDGE } from './mcp-trial-host-bridge.js';
import { defaultModelPlugin } from './settings/default-model.js';
import { optionalEntriesOf } from './startup-audit.js';
import {
  MCP_PLUGIN_MODULE,
  mcpProbePlugins,
  mcpReportLines,
  startMcpHostReport,
} from './per-thread-mcp-report.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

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

describe('mcpProbePlugins（#3861）', () => {
  const entry = (name: string, id?: string): PluginEntry => ({
    plugin: { name, apply() {} },
    ...(id !== undefined && { id }),
  });

  it('MCP 列、出廠列、選中的提供者原樣交出；使用者插的其他列與試組掉的列標成停用', () => {
    const mcp = entry('mcp');
    const droppedMcp = entry('mcp-dropped');
    const shipped = entry('todo');
    const userRow = entry('probe');
    const userProvider = entry('scripted-model', 'my-model');
    const otherProvider = entry('scripted-model', 'spare-model');
    const selection: PluginEntry = {
      plugin: defaultModelPlugin as PluginEntry['plugin'],
      config: { provider: 'my-model' },
    };
    const loaded = {
      rows: new Map<PluginEntry, { id: string; module: string }>([
        [mcp, { id: 'mcp-up', module: MCP_PLUGIN_MODULE }],
        [droppedMcp, { id: 'mcp-bad', module: MCP_PLUGIN_MODULE }],
        [shipped, { id: 'todo', module: '@nexus/plugin-todo' }],
        [userRow, { id: 'probe', module: './probe.ts' }],
        [userProvider, { id: 'my-model', module: '#settings/scripted-model' }],
        [otherProvider, { id: 'spare-model', module: '#settings/scripted-model' }],
        [selection, { id: 'agent-default-model', module: '#settings/default-model' }],
      ]),
    };
    const list = [mcp, droppedMcp, shipped, userRow, userProvider, otherProvider, selection];
    const out = mcpProbePlugins(loaded, list, new Set([droppedMcp]));
    expect(out[0]).toBe(mcp);
    expect(out[1]).toEqual({ ...droppedMcp, disabled: true });
    expect(out[2]).toBe(shipped);
    expect(out[3]).toEqual({ ...userRow, disabled: true });
    expect(out[4]).toBe(userProvider);
    expect(out[5]).toEqual({ ...otherProvider, disabled: true });
    expect(out[6]).toBe(selection);
  });

  it('試組掉的出廠列也標成停用', () => {
    const shipped = entry('todo');
    const loaded = { rows: new Map([[shipped, { id: 'todo', module: '@nexus/plugin-todo' }]]) };
    expect(mcpProbePlugins(loaded, [shipped], new Set([shipped]))[0]).toEqual({
      ...shipped,
      disabled: true,
    });
  });

  /** 照 serve 的組法：同一棵樹、同一份呼叫，先起動試組一次，再組報告那一次。 */
  async function serveLikeProbe(extraRows: readonly string[]) {
    const home = temps.tempDir('nexus-mcp-probe-plugins-', { base: '/var/tmp' });
    chmodSync(home, 0o700);
    const appliedPath = join(home, 'applied.txt');
    writeFileSync(
      join(home, 'probe.ts'),
      [
        "import { appendFileSync } from 'node:fs';",
        'export default {',
        "  name: 'probe',",
        `  apply() { appendFileSync(${JSON.stringify(appliedPath)}, 'x\\n'); },`,
        '};',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    seedHomePatch(
      home,
      [
        '- insert:',
        '    - id: probe',
        "      name: './probe.ts'",
        '    - id: mcp-down',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'down',
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: ['-e', 'process.exit(3)'],
          },
        })}`,
        ...extraRows,
        '',
      ].join('\n'),
    );
    const applied = () =>
      (existsSync(appliedPath) ? readFileSync(appliedPath, 'utf8') : '').split('\n').filter(Boolean)
        .length;
    const workspace = temps.tempDir('nexus-mcp-probe-workspace-', { base: '/var/tmp' });
    const root = createCordisRoot({ channel: entryApprovalChannel(undefined), contained: true });
    try {
      const loaded = await loadDefaultPlugins(
        {
          env: { [HARNESS_HOME_ENV]: home },
          serve: true,
          warn: (message) => {
            throw new Error(message);
          },
        },
        { tree: root.tree },
      );
      expect(loaded.dropped).toEqual([]);
      const assembly = await root.boot('serve', { plugins: loaded.plugins, cwd: workspace });
      const invocation = {
        live: false,
        workspace,
        optionalEntries: optionalEntriesOf(loaded, { live: false }),
      };
      const trial = await assembly.create(invocation, {
        session: { hostBridge: TRIAL_HOST_BRIDGE },
      });
      await trial.dispose();
      const afterTrial = applied();
      const probe = await assembly.create(invocation, {
        plugins: mcpProbePlugins(loaded, loaded.plugins, new Set()),
        session: { hostBridge: createHostBridge().bridge },
      });
      try {
        return { afterTrial, afterProbe: applied(), lines: mcpReportLines(loaded, probe) };
      } finally {
        await probe.dispose();
      }
    } finally {
      await root.dispose();
    }
  }

  const reportsDown = (lines: readonly string[]) =>
    lines.some((line) => line.startsWith('  mcp-down（@nexus/plugin-mcp）'));

  it('照 serve 的組法：使用者插的列只在起動試組 apply 一次，MCP 列照樣組、報得出來', async () => {
    const { afterTrial, afterProbe, lines } = await serveLikeProbe([]);
    expect(afterTrial).toBe(1);
    expect(afterProbe).toBe(1);
    expect(reportsDown(lines)).toBe(true);
  }, 30_000);

  it('agent-default-model 指到使用者插的提供者：報告那一次照樣組得起來', async () => {
    const { afterProbe, lines } = await serveLikeProbe([
      '    - id: my-model',
      "      name: '#settings/scripted-model'",
      '      config:',
      '        turns:',
      '          - content: 好',
      '- id: agent-default-model',
      '  config:',
      '    provider: my-model',
    ]);
    expect(afterProbe).toBe(1);
    expect(reportsDown(lines)).toBe(true);
  }, 30_000);
});
