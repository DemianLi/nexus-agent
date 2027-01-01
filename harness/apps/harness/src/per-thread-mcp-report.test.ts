import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PluginEntry } from '@nexus/core';
import {
  createHostBridge,
  HostCallError,
  type HostBridge,
  type HostClient,
} from '@nexus/host-bridge';
import { HostMcpClient } from '@nexus/plugin-mcp';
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
  compositionProbeBridge,
  MCP_PLUGIN_MODULE,
  mcpProbePlugins,
  mcpReportLines,
  type McpProbeOutcome,
  startCompositionMcpReport,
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
    const lines = mcpReportLines(
      loaded,
      {
        warnings: [
          { origin: { id: 'todo' }, message: '起動前印過了' },
          { origin: { id: 'mcp-down' }, message: '連不上' },
        ] as never,
        dropped: [],
      },
      false,
    );
    expect(lines).toEqual([
      '警告：1 則外掛掛上時交出的話：',
      '  mcp-down（@nexus/plugin-mcp）：連不上',
    ]);
  });

  it('只留 MCP 列掉的那一列；沒有 MCP 的話就是空的', () => {
    const lines = mcpReportLines(
      loaded,
      {
        warnings: [],
        dropped: [
          { entry: otherEntry, drop: { origin: { id: 'todo' }, stage: 'apply', message: '別的' } },
          {
            entry: mcpEntry,
            drop: { origin: { id: 'mcp-down' }, stage: 'apply', message: '拋了' },
          },
        ] as never,
      },
      false,
    );
    expect(lines[0]).toBe('警告：1 列沒有掛上，其餘照樣起來：');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('mcp-down');
    expect(lines[1]).toContain('拋了');
    expect(
      mcpReportLines(
        loaded,
        {
          warnings: [{ origin: { id: 'todo' }, message: '別的' }] as never,
          dropped: [],
        },
        false,
      ),
    ).toEqual([]);
  });

  it('組合模式：不說其餘照樣起來', () => {
    const drop = { origin: { id: 'mcp-down' }, stage: 'apply', message: '拋了' };
    const probe = { warnings: [], dropped: [{ entry: mcpEntry, drop }] as never };
    expect(mcpReportLines(loaded, probe, true)[0]).toBe('警告：1 列沒有掛上：');
  });
});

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

/** 假的宿主連線：`probe` 的回答由 `answer` 給；回 `HostCallError` 的斷線碼時連線跟著掉回 `connecting`。 */
function probeHost(
  answer: (payload: unknown, signal: AbortSignal | undefined) => Promise<unknown>,
) {
  const host = fakeHost();
  const calls: unknown[] = [];
  const client = Object.assign(host, {
    waitReady: () => Promise.resolve(host.state === 'ready'),
    call(service: string, method: string, payload: unknown, options?: { signal?: AbortSignal }) {
      calls.push([service, method, payload]);
      return answer(payload, options?.signal).catch((error: unknown) => {
        if (error instanceof HostCallError && /^host_/u.test(error.code)) host.state = 'connecting';
        throw error;
      });
    },
  });
  return { host: client, calls };
}

/** 組一次：對 `names` 各開一次 `open`，每台回一行 `<名字>：<警告或 ok>`，開不起來回錯誤碼。 */
function openEach(names: readonly string[]) {
  return async (bridge: HostBridge): Promise<readonly string[]> => {
    const lines: string[] = [];
    for (const serverName of names) {
      const abort = new AbortController();
      let document = '';
      await new Promise<void>((done) => {
        bridge
          .call(
            'mcp/client',
            'open',
            { server: { serverName } },
            {
              signal: abort.signal,
              onChunk: (chunk) => {
                if (typeof chunk === 'string') document = chunk;
                else done();
              },
            },
          )
          .catch((error: unknown) => {
            if (error instanceof HostCallError && error.code !== 'cancelled') {
              document = JSON.stringify({ warning: error.code });
            }
            done();
          });
      });
      abort.abort();
      const { warning } = JSON.parse(document) as { warning: string | null };
      lines.push(`${serverName}：${warning ?? 'ok'}`);
    }
    return lines;
  };
}

function compositionStarted(
  host: ReturnType<typeof probeHost>['host'],
  probe: (bridge: HostBridge) => Promise<readonly string[]>,
) {
  const warn = vi.fn<(line: string) => void>();
  const report = startCompositionMcpReport({
    token: 'token',
    hostSocket: '/nonexistent/host.sock',
    warn,
    probe,
    connect: (handle) => {
      handle.attach(host as unknown as HostClient);
      return host;
    },
  });
  return { warn, report };
}

describe('startCompositionMcpReport', () => {
  it('宿主就緒後用 probe 只送名字（elicitation 開）：連得上、帶警告、服務錯各照宿主的字', async () => {
    const { host, calls } = probeHost((payload) => {
      const { name } = payload as { name: string };
      if (name === 'strict') return Promise.reject(new HostCallError('service_error', '連不上'));
      return Promise.resolve({ warning: name === 'down' ? '拒絕連線' : null });
    });
    const { warn, report } = compositionStarted(host, openEach(['up', 'down', 'strict']));
    await tick();
    expect(calls).toEqual([]);
    host.ready();
    await report.done;
    expect(calls).toEqual(
      ['up', 'down', 'strict'].map((name) => ['mcp/client', 'probe', { name, elicitation: true }]),
    );
    expect(warn.mock.calls).toEqual([['up：ok'], ['down：拒絕連線'], ['strict：service_error']]);
    expect(host.closed).toBe(1);
  });

  for (const code of ['host_lost', 'host_unavailable'] as const) {
    it(`${code}：不報成 server 連不上，等宿主下一次就緒再問`, async () => {
      let asked = 0;
      const { host, calls } = probeHost(() => {
        asked += 1;
        return asked === 1
          ? Promise.reject(new HostCallError(code, '宿主不在'))
          : Promise.resolve({ warning: null });
      });
      const { warn, report } = compositionStarted(host, openEach(['docs']));
      host.ready();
      await tick();
      await tick();
      expect(calls).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
      host.ready();
      await report.done;
      expect(calls).toHaveLength(2);
      expect(warn.mock.calls).toEqual([['docs：ok']]);
    });
  }

  it('等下一次就緒的期間收尾：停下，一行都不印', async () => {
    const { host, calls } = probeHost(() =>
      Promise.reject(new HostCallError('host_lost', '宿主不在')),
    );
    const { warn, report } = compositionStarted(host, openEach(['docs']));
    host.ready();
    await tick();
    await tick();
    await report.close();
    expect(calls).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('不擋起動：宿主一直不回時照樣回來；收尾中止還在等的那一次，一行都不印', async () => {
    let signal: AbortSignal | undefined;
    const { host } = probeHost((_payload, given) => {
      signal = given;
      return new Promise((_resolve, reject) => {
        given?.addEventListener('abort', () => {
          reject(new HostCallError('cancelled', '呼叫端取消了'));
        });
      });
    });
    const { warn, report } = compositionStarted(host, openEach(['docs']));
    host.ready();
    await tick();
    await tick();
    expect(signal?.aborted).toBe(false);
    await report.close();
    expect(signal?.aborted).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    await report.close();
  });

  for (const code of ['unknown_method', 'denied'] as const) {
    it(`舊版宿主回 ${code}：只印一行試連做不了，不把每台報成連不上`, async () => {
      const { host } = probeHost(() => Promise.reject(new HostCallError(code, '沒有')));
      const { warn, report } = compositionStarted(host, openEach(['a', 'b']));
      host.ready();
      await report.done;
      expect(warn.mock.calls).toEqual([
        ['[MCP] 宿主做不了試連（版本比 serve 舊），起動時不報連不上的 MCP server'],
      ]);
    });
  }

  it('叫宿主丟的不是 HostCallError：往外拋，記一行原因', async () => {
    const { host } = probeHost(() => Promise.reject(new Error('框編不出來')));
    const { warn, report } = compositionStarted(host, async (bridge) => {
      await bridge.call('mcp/client', 'open', { server: { serverName: 'docs' } });
      return [];
    });
    host.ready();
    await report.done;
    expect(warn.mock.calls).toEqual([['[MCP] 起動後經宿主試連 MCP server 失敗：框編不出來']]);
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
    const userProvider = entry('model-script', 'my-model');
    const otherProvider = entry('model-script', 'spare-model');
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
        [userProvider, { id: 'my-model', module: '@nexus/plugin-model-script' }],
        [otherProvider, { id: 'spare-model', module: '@nexus/plugin-model-script' }],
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
        return { afterTrial, afterProbe: applied(), lines: mcpReportLines(loaded, probe, false) };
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
      "      name: '@nexus/plugin-model-script'",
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
