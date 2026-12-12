/**
 * 樹上那一條路：{@link mountServer} 在同一條 thread 上的撞名與 hub 的共用，和 {@link apply} 要宿主的 `threadSource`。
 * 用一條假的 {@link ToolThread}，不經宿主；宿主那一側的語意在 `harness/apps/harness/src/thread-source.test.ts`。
 */
import type { ToolThread } from '@nexus/tools';
import { describe, expect, it } from 'vitest';

import {
  MCP_CREDENTIALS_SERVICE,
  MCP_GUARD_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_POOL_SERVICE,
  MCP_SANDBOX_SERVICE,
} from '@nexus/tools';

import { RESOURCE_TOOL_NAMES } from './hub.js';
import { apply, MCP_HOST_BRIDGE_SERVICE, manifest, mcpConfigSchema, mountServer } from './index.js';
import type { HostCaller, McpConfig, McpHostRowBuilder } from './index.js';

interface FakeThread {
  readonly thread: ToolThread;
  readonly tools: string[];
  readonly sections: string[];
  readonly warnings: string[];
  dispose(): Promise<void>;
}

function fakeThread(services: Readonly<Record<string, unknown>> = {}): FakeThread {
  const tools: string[] = [];
  const sections: string[] = [];
  const warnings: string[] = [];
  const disposers: (() => unknown)[] = [];
  const thread: ToolThread = {
    services: { get: (name: string) => services[name] },
    register(tool) {
      tools.push(tool.name);
      return () => {};
    },
    gate: () => () => {},
    admit: () => () => {},
    section(section) {
      sections.push(section.name);
      return () => {};
    },
    onDispose(dispose) {
      disposers.push(dispose);
    },
    logger: {
      warn(message) {
        warnings.push(message);
      },
    },
    shared: {},
  };
  return {
    thread,
    tools,
    sections,
    warnings,
    async dispose() {
      for (const dispose of disposers.splice(0).reverse()) await dispose();
    },
  };
}

/** 一台連不上的 server：spawn 當場失敗，走「收成警告、這一次沒有工具」那條路，不起子行程。 */
function unreachableConfig(serverName: string) {
  return mcpConfigSchema.parse({
    serverName,
    connection: { transport: 'stdio', command: '/nonexistent/nexus-mcp-on-tree' },
  });
}

describe('mountServer（樹上）', () => {
  it('同一條 thread 上同一個 serverName 掛兩次：後來那一次在連線之前就拋，收掉之後名字釋放', async () => {
    const t = fakeThread();
    await mountServer(t.thread, unreachableConfig('srv'));
    expect(t.warnings).toHaveLength(1);

    await expect(mountServer(t.thread, unreachableConfig('srv'))).rejects.toThrow(
      'MCP 伺服器 "srv" 在這條 thread 上已經有一列掛了，同一個 serverName 不能掛兩次',
    );
    // 拋在連線之前：沒有第二則連不上的警告。
    expect(t.warnings).toHaveLength(1);

    await t.dispose();
    await mountServer(t.thread, unreachableConfig('srv'));
    expect(t.warnings).toHaveLength(2);
  });

  it('不同的 thread 各自預留：同一個 serverName 在兩條 thread 上都掛得上', async () => {
    const a = fakeThread();
    const b = fakeThread();
    await mountServer(a.thread, unreachableConfig('srv'));
    await mountServer(b.thread, unreachableConfig('srv'));
    expect([a.warnings.length, b.warnings.length]).toEqual([1, 1]);
  });

  it('同一條 thread 上兩台共用一個 hub：資源工具與提示詞段只登記一次；建它的那一列收掉之後，hub 不再留在 shared', async () => {
    const t = fakeThread();
    await mountServer(t.thread, unreachableConfig('srv'));
    await mountServer(t.thread, unreachableConfig('srv2'));
    expect([...t.tools].sort()).toEqual([...RESOURCE_TOOL_NAMES].sort());
    expect(t.sections).toHaveLength(1);

    // 工具與段由宿主跟著 thread 撤，假 thread 不撤；這裡只看 hub 有沒有從 shared 拿掉：再掛會另建一個、再登記一段。
    await t.dispose();
    await mountServer(t.thread, unreachableConfig('srv'));
    expect(t.sections).toHaveLength(2);
  });
});

describe('apply（行程級）', () => {
  it('宿主的工具接縫沒有 threadSource：拋', () => {
    expect(() => {
      apply(
        { log: { info: () => undefined }, tools: {} },
        unreachableConfig('srv'),
        new AbortController().signal,
      );
    }).toThrow('mcp 要宿主的 tools.threadSource()');
  });

  it('signal 已經中止：不登記任何來源', () => {
    let registered = 0;
    apply(
      {
        log: { info: () => undefined },
        tools: {
          threadSource: () => {
            registered += 1;
            return () => {};
          },
        },
      },
      unreachableConfig('srv'),
      AbortSignal.abort(),
    );
    expect(registered).toBe(0);
  });

  it('manifest 是 v2，取 tools 與五個 provider: host 的選配介面', () => {
    expect(manifest.contract).toBe('v2');
    expect(manifest.consumes.map((consume) => consume.token)).toEqual([
      'tools',
      'mcp.pool@1',
      'mcp.host-row@1',
      'mcp.credentials@1',
      'mcp.sandbox-wrapper@1',
      'mcp.guard-wrapper@1',
    ]);
    for (const consume of manifest.consumes.slice(1)) {
      expect(consume).toMatchObject({ optional: true, provider: 'host' });
    }
    expect(manifest.consumes[0]?.provider).toBeUndefined();
  });
});

const HOST_INTERFACES = [
  MCP_POOL_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_CREDENTIALS_SERVICE,
  MCP_SANDBOX_SERVICE,
  MCP_GUARD_SERVICE,
] as const;

describe('mountServer：五個宿主介面經 handle 取', () => {
  it('五個介面都向 handle 要，一次都沒碰 thread.services', async () => {
    const t = fakeThread();
    const asked: string[] = [];
    const touched: string[] = [];
    (t.thread.services as { get(name: string): unknown }).get = (name) => {
      touched.push(name);
      return undefined;
    };
    const hosts = Object.fromEntries(
      HOST_INTERFACES.map((name) => [
        name,
        {
          forThread: (thread: object) => {
            expect(thread).toBe(t.thread);
            asked.push(name);
            return Promise.resolve(undefined);
          },
        },
      ]),
    );
    await mountServer(t.thread, unreachableConfig('srv'), hosts);
    expect(asked.sort()).toEqual([...HOST_INTERFACES].sort());
    for (const name of HOST_INTERFACES) expect(touched).not.toContain(name);
    await t.dispose();
  });

  it.each(HOST_INTERFACES)(
    '%s 缺席：那一列照常掛上（連不上收成警告），行為同介面不存在',
    async (name) => {
      const t = fakeThread();
      const hosts = { [name]: { forThread: () => Promise.resolve(undefined) } };
      await mountServer(t.thread, unreachableConfig('srv'), hosts);
      const baseline = fakeThread();
      await mountServer(baseline.thread, unreachableConfig('srv'), {});
      expect(t.tools).toEqual(baseline.tools);
      await baseline.dispose();
      expect(t.warnings.join('\n')).toContain('srv');
      await t.dispose();
    },
  );

  it('manifest 沒宣告 provider: host 就沒有 handle：apply 傳進來的 handles 少了它，mountServer 把它當缺席', async () => {
    const t = fakeThread();
    await mountServer(t.thread, unreachableConfig('srv'), {});
    expect(t.warnings.join('\n')).toContain('srv');
    await t.dispose();
  });
});

describe('mountServer：宣告了 sandbox 的 stdio 列走宿主時誰包沙箱（#3964）', () => {
  const sandboxed = mcpConfigSchema.parse({
    serverName: 'srv',
    connection: {
      transport: 'stdio',
      command: '/nonexistent/nexus-mcp-sandboxed',
      args: ['a'],
      sandbox: { readable: ['/data'] },
    },
  });

  function hostSide(sandboxedByHost: boolean) {
    const rows: McpConfig['connection'][] = [];
    const opened: unknown[] = [];
    const asked: string[] = [];
    const build = (config: McpConfig) => {
      rows.push(config.connection);
      return { serverName: config.serverName };
    };
    const row: McpHostRowBuilder = sandboxedByHost
      ? Object.assign(build, { sandboxedByHost: true as const })
      : build;
    const bridge: HostCaller = {
      call(_service, method, payload) {
        if (method === 'open') opened.push(payload);
        return Promise.reject(new Error('假宿主不連線'));
      },
      onReady: () => () => undefined,
    };
    const handle = <T>(name: string, value: T) => ({
      forThread: (): Promise<T> => {
        asked.push(name);
        return Promise.resolve(value);
      },
    });
    return { rows, opened, asked, row, bridge, handle };
  }

  it('宿主列沒標 sandboxedByHost（per-thread）：照舊在這一側包，宿主列收到包過的 command', async () => {
    const side = hostSide(false);
    const t = fakeThread({ [MCP_HOST_BRIDGE_SERVICE]: side.bridge });
    const wrap = () => Promise.resolve({ command: '/wrapped/sandbox', args: ['--', 'x'] });
    await mountServer(t.thread, sandboxed, {
      [MCP_HOST_ROW_SERVICE]: side.handle(MCP_HOST_ROW_SERVICE, side.row),
      [MCP_SANDBOX_SERVICE]: side.handle(MCP_SANDBOX_SERVICE, wrap),
    });
    expect(side.rows).toEqual([
      { transport: 'stdio', command: '/wrapped/sandbox', args: ['--', 'x'] },
    ]);
    expect(side.opened).toHaveLength(1);
  });

  it('宿主列沒標 sandboxedByHost、宿主沒給沙箱包裝：拒絕連線，宿主列與門面都沒碰到', async () => {
    const side = hostSide(false);
    const t = fakeThread({ [MCP_HOST_BRIDGE_SERVICE]: side.bridge });
    await mountServer(t.thread, sandboxed, {
      [MCP_HOST_ROW_SERVICE]: side.handle(MCP_HOST_ROW_SERVICE, side.row),
    });
    expect(side.rows).toEqual([]);
    expect(side.opened).toEqual([]);
    expect(t.warnings).toHaveLength(1);
    expect(t.warnings[0]).toContain('這個宿主沒有沙箱，宣告了 sandbox 的 server 不連線');
  });

  it('宿主列標了 sandboxedByHost、有門面：不向沙箱與守衛要包裝，原樣交宿主列', async () => {
    const side = hostSide(true);
    const t = fakeThread({ [MCP_HOST_BRIDGE_SERVICE]: side.bridge });
    await mountServer(t.thread, sandboxed, {
      [MCP_HOST_ROW_SERVICE]: side.handle(MCP_HOST_ROW_SERVICE, side.row),
      [MCP_SANDBOX_SERVICE]: side.handle(MCP_SANDBOX_SERVICE, undefined),
      [MCP_GUARD_SERVICE]: side.handle(MCP_GUARD_SERVICE, undefined),
    });
    expect(side.asked).toEqual([MCP_HOST_ROW_SERVICE]);
    expect(side.rows).toEqual([sandboxed.connection]);
    expect(side.opened).toHaveLength(1);
  });

  it('宿主列的取用被拒（葉子沒接上內核的授權）：收成警告、不拋，沙箱與守衛也不再要', async () => {
    const side = hostSide(false);
    const t = fakeThread({ [MCP_HOST_BRIDGE_SERVICE]: side.bridge });
    await mountServer(t.thread, sandboxed, {
      [MCP_HOST_ROW_SERVICE]: {
        forThread: () => {
          side.asked.push(MCP_HOST_ROW_SERVICE);
          return Promise.reject(new Error('denied: 沒有授權'));
        },
      },
      [MCP_SANDBOX_SERVICE]: side.handle(MCP_SANDBOX_SERVICE, undefined),
    });
    expect(side.asked).toEqual([MCP_HOST_ROW_SERVICE]);
    expect(side.opened).toEqual([]);
    expect(t.warnings).toHaveLength(1);
    expect(t.warnings[0]).toContain('denied: 沒有授權');
  });

  it('宿主列標了 sandboxedByHost、沒有門面：不連線、交出警告，不向池要、也不自己連', async () => {
    const side = hostSide(true);
    const t = fakeThread();
    await mountServer(t.thread, sandboxed, {
      [MCP_HOST_ROW_SERVICE]: side.handle(MCP_HOST_ROW_SERVICE, side.row),
      [MCP_POOL_SERVICE]: side.handle(MCP_POOL_SERVICE, undefined),
      [MCP_SANDBOX_SERVICE]: side.handle(MCP_SANDBOX_SERVICE, undefined),
    });
    expect(side.asked).toEqual([MCP_HOST_ROW_SERVICE]);
    expect(side.rows).toEqual([]);
    expect(t.warnings).toHaveLength(1);
    expect(t.warnings[0]).toContain('這一列的沙箱與守衛由宿主包，沒有宿主門面就不連線');
  });
});
