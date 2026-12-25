import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWireClient } from '@nexus/wire';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCliPairLinks, MCP_COLLECT_MS } from './cli-composition.js';
import type { CliPairOptions, startCliPair } from './cli-composition.js';
import { fetchWithCookie, loginToServe } from './fixtures.js';
import { freePort } from './free-port.fixture.js';
import { PROCESS_SHUTDOWN_TIMEOUT_MS } from './process-shutdown.js';
import {
  compositionBinary,
  HOST_LADDER_TAIL_MS,
  SERVE_DRAIN_BUDGET_MS,
  SERVE_HOST_STOP_MS,
  SERVE_MCP_STOP_GRACE_MS,
  SERVE_PAIR_STOP_MS,
  startServeComposition,
} from './serve-composition.js';
import { parseServeArgs, runServe } from './serve-run.js';
import type { ServeCompositionMode } from './serve-run.js';
import { opsEndpointsConfigSchema } from './settings/ops-endpoints.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();
const LISTENING = 'nexus-agent 在 http://';

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-serve-pair-'));
  temps.trackTemp(dir);
  return dir;
}

function gate(): { readonly promise: Promise<void>; readonly open: () => void } {
  let open = (): void => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

describe('compositionBinary', () => {
  const supervisorBinary = join('/opt', 'nexus', 'native', 'nexus-supervisor');

  it('環境變數有值就用它，不看設定列', () => {
    expect(
      compositionBinary(
        { mode: 'composition', supervisorBinary },
        { NEXUS_COMPOSITION_BIN: '/elsewhere/nexus-composition' },
      ),
    ).toBe('/elsewhere/nexus-composition');
  });

  it('環境變數沒設或是空字串：取設定列監督行程旁邊的 nexus-composition', () => {
    const sibling = join('/opt', 'nexus', 'native', 'nexus-composition');
    expect(compositionBinary({ mode: 'composition', supervisorBinary }, {})).toBe(sibling);
    expect(
      compositionBinary({ mode: 'composition', supervisorBinary }, { NEXUS_COMPOSITION_BIN: '' }),
    ).toBe(sibling);
  });

  it('兩者都沒有：回 undefined', () => {
    expect(compositionBinary({ mode: 'composition' }, {})).toBeUndefined();
  });
});

describe('runServe 的模式', () => {
  it('composition 跟 front 或 conversation 一起給就拋', async () => {
    const composition = { hostBridge: {} as never, beforeListen: async () => {} };
    await expect(runServe({ argv: [], composition, front: {} as never })).rejects.toThrow(
      'front、conversation 與 composition 只能給一個',
    );
    await expect(runServe({ argv: [], composition, conversation: {} as never })).rejects.toThrow(
      'front、conversation 與 composition 只能給一個',
    );
  });
});

describe('createCliPairLinks', () => {
  it('要日誌才建日誌那一條，MCP 那一條一律建', () => {
    const without = createCliPairLinks(false);
    expect(without.sessionLog).toBeUndefined();
    expect(without.mcp).toBeDefined();
    expect(createCliPairLinks(true).sessionLog).toBeDefined();
  });
});

describe('macOS 原生 serve 收尾的預算（#3958）', () => {
  it('/readyz 時間窗的上限就是預算裡的那一段：設定列多 1 毫秒就被拒', () => {
    const drain = (drainMs: number) =>
      opsEndpointsConfigSchema.safeParse({ probes: { drainMs } }).success;
    expect(drain(SERVE_DRAIN_BUDGET_MS)).toBe(true);
    expect(drain(SERVE_DRAIN_BUDGET_MS + 1)).toBe(false);
  });

  it('serve 收自己、等一對（兩支同時）、強制收那一步，最壞加起來短於 serve 的收尾上限', () => {
    const worst =
      SERVE_DRAIN_BUDGET_MS + Math.max(SERVE_PAIR_STOP_MS, SERVE_HOST_STOP_MS) + MCP_COLLECT_MS;
    expect(worst).toBeLessThan(PROCESS_SHUTDOWN_TIMEOUT_MS);
  });

  it('宿主收 MCP server 的梯度跑得完才輪到強制收', () => {
    expect(2 * SERVE_MCP_STOP_GRACE_MS + HOST_LADDER_TAIL_MS).toBeLessThan(SERVE_HOST_STOP_MS);
  });

  it('梯度最後一段的數字跟宿主的原始碼一致（KILL_WAIT 0.5 秒、兩個 20 毫秒的 POLL）', () => {
    const stdio = readFileSync(
      fileURLToPath(
        new URL('../../../native/sandbox-spawner/host/src/mcp/stdio.rs', import.meta.url),
      ),
      'utf8',
    );
    const millis = (name: string): number =>
      Number(
        new RegExp(`const ${name}: Duration = Duration::from_millis\\((\\d+)\\);`, 'u').exec(
          stdio,
        )?.[1],
      );
    expect(millis('KILL_WAIT') + 2 * millis('POLL')).toBe(HOST_LADDER_TAIL_MS);
  });
});

describe('composition 模式：一對起好之後才開始聽（#4369）', () => {
  async function options(beforeListen: ServeCompositionMode['beforeListen']) {
    const dir = await tempDir();
    const port = await freePort();
    const lines: string[] = [];
    return {
      port,
      lines,
      home: dir,
      run: () =>
        runServe({
          argv: ['--port', String(port)],
          cwd: dir,
          env: { HOME: dir, NEXUS_AGENT_HOME: dir },
          log: (line) => lines.push(line),
          composition: { hostBridge: {} as never, beforeListen },
        }),
    };
  }

  it('beforeListen 回來之前沒在聽、沒印網址；回來之後兩樣都有', async () => {
    const entered = gate();
    const release = gate();
    const serve = await options(async () => {
      entered.open();
      await release.promise;
    });
    const starting = serve.run();
    await entered.promise;
    expect(await listening(serve.port)).toBe(false);
    expect(serve.lines.join('\n')).not.toContain(LISTENING);
    release.open();
    const running = await starting;
    expect(serve.lines.join('\n')).toContain(LISTENING);
    expect(await listening(serve.port)).toBe(true);
    await running?.close({ drain: false });
  });

  it('beforeListen 拋錯：啟動失敗拋原本那個錯、沒在聽、home 鎖放掉', async () => {
    const failure = new Error('一對起不來');
    const serve = await options(() => Promise.reject(failure));
    await expect(serve.run()).rejects.toBe(failure);
    expect(serve.lines.join('\n')).not.toContain(LISTENING);
    expect(await listening(serve.port)).toBe(false);
    const again = await runServe({
      argv: ['--port', String(serve.port)],
      cwd: serve.home,
      env: { HOME: serve.home, NEXUS_AGENT_HOME: serve.home },
      log: () => {},
    });
    await again?.close({ drain: false });
  });

  it('橋沒接上就開對話：明確拒絕，不組出少掉 v2 列的對話', async () => {
    const serve = await options(async () => {});
    const running = await serve.run();
    try {
      const cookie = await loginToServe({ url: running!.url, home: serve.home });
      const client = createWireClient({ baseUrl: running!.url, fetch: fetchWithCookie(cookie) });
      expect(await client.runStart('thread-early', '你好')).toMatchObject({ type: 'error' });
      expect(serve.lines.join('\n')).toContain('組合行程的橋還沒接上');
    } finally {
      await running?.close({ drain: false });
    }
  });
});

describe('startServeComposition：一對與 serve 的先後（#4369）', () => {
  const added: (() => void)[] = [];

  let printed: string[] = [];

  beforeEach(() => {
    printed = [];
    vi.spyOn(console, 'log').mockImplementation((line) => void printed.push(String(line)));
    const emitter: NodeJS.EventEmitter = process;
    for (const event of ['SIGHUP', 'exit']) {
      const before = emitter.listeners(event);
      added.push(() => {
        for (const listener of emitter.listeners(event)) {
          if (!before.includes(listener)) emitter.off(event, listener as () => void);
        }
      });
    }
  });

  afterEach(() => {
    for (const restore of added.splice(0)) restore();
    vi.restoreAllMocks();
  });

  async function composition(
    whileStarting: (bridgeLost: CliPairOptions['exit']) => unknown = () => {},
    port?: number,
  ) {
    const dir = await tempDir();
    const listenOn = port ?? (await freePort());
    const argv = ['--port', String(listenOn)];
    const close = vi.fn(async () => {});
    const exit = vi.fn();
    let bridgeLost: CliPairOptions['exit'] | undefined;
    const start: typeof startCliPair = async (pair) => {
      bridgeLost = pair.exit;
      await whileStarting(pair.exit);
      return { close, kill: () => false, sessionLog: undefined, hostBridge: {} as never };
    };
    return {
      port: listenOn,
      close,
      exit,
      bridgeLost: (code: number) => bridgeLost!(code),
      run: () =>
        startServeComposition({
          argv,
          invocation: parseServeArgs(argv),
          launch: { mode: 'composition' },
          env: { HOME: dir, NEXUS_AGENT_HOME: dir },
          cwd: dir,
          exit,
          start,
        }),
    };
  }

  it('橋在一對起好之前就斷：照樣聽，之後收 serve 再叫 exit', async () => {
    const serve = await composition((lost) => void lost(70));
    await serve.run();
    await vi.waitFor(() => expect(serve.exit).toHaveBeenCalledWith(70));
    expect(serve.exit).toHaveBeenCalledOnce();
    expect(await listening(serve.port)).toBe(false);
  });

  it('橋在一對起好之後、serve 交出之前斷：同樣收 serve 再叫 exit', async () => {
    const serve = await composition((lost) => {
      setImmediate(() => void lost(70));
    });
    await serve.run();
    await vi.waitFor(() => expect(serve.exit).toHaveBeenCalledWith(70));
    expect(await listening(serve.port)).toBe(false);
  });

  it('葉子等 exit 回來才放手（連不上橋）：回呼立刻返回，啟動失敗、不叫 exit', async () => {
    const serve = await composition(async (lost) => {
      await lost(71);
      throw new Error('連不上橋');
    });
    await expect(serve.run()).rejects.toThrow('連不上橋');
    await new Promise((resolve) => setImmediate(resolve));
    expect(serve.exit).not.toHaveBeenCalled();
    expect(await listening(serve.port)).toBe(false);
  }, 10_000);

  it('serve 交出之後橋才斷：收 serve 之後叫 exit', async () => {
    const serve = await composition();
    const running = await serve.run();
    expect(printed.join('\n')).toContain(LISTENING);
    expect(await listening(serve.port)).toBe(true);
    await serve.bridgeLost(70);
    await vi.waitFor(() => expect(serve.exit).toHaveBeenCalledWith(70));
    expect(await listening(serve.port)).toBe(false);
    await running?.close({ drain: false }).catch(() => undefined);
  });

  it('serve 起不來（埠被佔）：收一對，訊息不怪組合行程', async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
    const address = holder.address();
    if (address === null || typeof address === 'string') throw new Error('拿不到埠');
    try {
      const serve = await composition(undefined, address.port);
      const error = await serve.run().then(
        () => undefined,
        (reason: NodeJS.ErrnoException) => reason,
      );
      expect(error?.code).toBe('EADDRINUSE');
      expect(error?.message).not.toContain('nexus-composition');
      expect(serve.close).toHaveBeenCalledOnce();
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  it('只問用法（--help）：不起一對', async () => {
    const start = vi.fn<typeof startCliPair>();
    const argv = ['--help'];
    const dir = await tempDir();
    await expect(
      startServeComposition({
        argv,
        invocation: parseServeArgs(argv),
        launch: { mode: 'composition' },
        env: { HOME: dir, NEXUS_AGENT_HOME: dir },
        cwd: dir,
        exit: vi.fn(),
        start,
      }),
    ).resolves.toBeUndefined();
    expect(start).not.toHaveBeenCalled();
  });

  it('起一對帶的選項：有執行檔位置與日誌根才帶，沒有就不帶那兩個鍵', async () => {
    const dir = await tempDir();
    const argv = ['--port', '0'];
    const seen: CliPairOptions[] = [];
    const start: typeof startCliPair = async (pair) => {
      seen.push(pair);
      return {
        close: async () => {},
        kill: () => false,
        sessionLog: undefined,
        hostBridge: {} as never,
      };
    };
    const serve = async (env: NodeJS.ProcessEnv, invocationArgv: readonly string[]) => {
      const running = await startServeComposition({
        argv,
        invocation: parseServeArgs(invocationArgv),
        launch: { mode: 'composition' },
        env: { HOME: dir, NEXUS_AGENT_HOME: dir, ...env },
        cwd: dir,
        exit: vi.fn(),
        start,
      });
      await running?.close({ drain: false });
    };

    const binary = join(dir, 'nexus-composition');
    await serve({ NEXUS_COMPOSITION_BIN: binary }, argv);
    // 會話日誌指進工作區：解不出日誌根。
    const workspace = await tempDir();
    await serve({}, ['--workspace', workspace, '--session-log', join(workspace, 'log')]);

    expect(seen[0]).toMatchObject({ binary, sessionLogRoot: join(dir, 'sessions') });
    expect(seen[0]?.links?.sessionLog).toBeDefined();
    expect(seen[1]).not.toHaveProperty('binary');
    expect(seen[1]).not.toHaveProperty('sessionLogRoot');
    expect(seen[1]?.links?.sessionLog).toBeUndefined();
  });

  it('正常收尾：收完 serve 收一對', async () => {
    const serve = await composition();
    const running = await serve.run();
    expect(serve.close).not.toHaveBeenCalled();
    await running?.close({ drain: false });
    expect(serve.close).toHaveBeenCalledOnce();
  });
});
