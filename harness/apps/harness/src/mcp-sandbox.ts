/**
 * MCP stdio server 怎麼起：沒宣告 `sandbox` 的見 {@link createMcpGuardWrapper}；宣告了的：command 換成
 * spawner 的 `--exec`，它上好沙箱再 exec。不走常駐那一支：`connection.ts` 開的是 SDK 的 `StdioClientTransport`，只收 command 與 args。
 *
 * 讀根是系統執行期的目錄與檔、`command`、`cwd` 與宣告的 `readable`，寫根是宣告的 `writable`。宣告的路徑、`command`、`cwd` 都不能包住
 * `$HOME` 或 serve 的 home，也不能落在 serve 的 home 底下；判斷前先 realpath，違反就不連線。系統那幾項若包住這兩個 home，那一項不給，不算拒絕。
 * `--read`、`--write` 全是 realpath：重連用同一份 args，這些路徑若被換成連結，`--exec` 拒絕。
 *
 * @module
 */

import { access, constants, open, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';

import {
  proxyEnvironmentForChild,
  proxyOverlayForChild,
  resolveProxyPolicy,
  scrubbedParentEnv,
} from '@nexus/core';
import type {
  McpGuardRequest,
  McpGuardWrapper,
  McpSandboxRequest,
  McpSandboxWrapper,
} from '@nexus/plugin-mcp';

import type { LaunchEnvironment } from './launch-env.js';
import { SYSTEM_READABLE } from './git-sandbox.js';
import { resolveHarnessHome } from './harness-home.js';
import { findSpawnerBinary } from './tool-launcher.js';

/** 系統執行期之外，server 常見的直譯器起動時會讀的檔。Node 讀不到 OpenSSL 設定就結束。 */
const MCP_SYSTEM_READABLE = [
  ...SYSTEM_READABLE,
  '/etc/ssl/openssl.cnf',
  '/etc/pki/tls/openssl.cnf',
  '/etc/localtime',
] as const;

const SHEBANG = Buffer.from('#!');
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

const within = (root: string, path: string): boolean => {
  const fromRoot = relative(root, path);
  return fromRoot !== '..' && !fromRoot.startsWith('../') && !isAbsolute(fromRoot);
};

/** `PATH` 裡第一支能執行的；帶斜線的以 `cwd` 為基準。 */
async function findCommand(
  request: Pick<McpSandboxRequest, 'command' | 'cwd' | 'path'>,
): Promise<string | undefined> {
  const base = resolve(request.cwd ?? '.');
  const candidates = request.command.includes('/')
    ? [resolve(base, request.command)]
    : (request.path ?? process.env['PATH'] ?? '')
        .split(delimiter)
        .filter((dir) => dir !== '')
        .map((dir) => resolve(base, join(dir, request.command)));
  for (const candidate of candidates) {
    if (
      await access(candidate, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return candidate;
  }
  return undefined;
}

async function resolveCommand(request: McpSandboxRequest): Promise<string> {
  const found = await findCommand(request);
  if (found === undefined) throw new Error(`找不到可執行的 ${request.command}`);
  return found;
}

/** 包裝需要的主機事實，測試換掉。 */
export interface McpSandboxHost {
  readonly platform: NodeJS.Platform;
  /** spawner 執行檔；找不到是 `undefined`。 */
  readonly binary: string | undefined;
  /** serve 的 home。 */
  readonly serveHome: string;
  /** 使用者的 `$HOME` 與帳號的 home。 */
  readonly userHomes: readonly string[];
}

const productHost = (env: NodeJS.ProcessEnv = process.env): McpSandboxHost => ({
  platform: process.platform,
  binary: findSpawnerBinary(),
  serveHome: resolveHarnessHome(env),
  userHomes: [env['HOME'] || homedir(), homedir()],
});

/** 宿主包 stdio server 要的主機事實，寫進清單的 `stdioHost`（宿主 `mcp/wrap.rs`）。 */
export interface McpStdioHost {
  /** 清過的父環境，宿主疊在設定的 `env` 底下。 */
  readonly parentEnv: Readonly<Record<string, string>>;
  /** spawner 執行檔；找不到就沒有。 */
  readonly spawner?: string;
  readonly systemReadable: readonly string[];
  readonly serveHome: string;
  readonly userHomes: readonly string[];
}

/**
 * @param env - 啟動端的行程環境，帶 `--live` 時疊上兩層 `.env` 的值。
 * @param launchEnv - 對話行程解代理政策用的那份啟動環境。
 * @returns `parentEnv` 同對話行程 `hostStdioConnection` 給 stdio server 的父環境。
 */
export function mcpStdioHost(env: NodeJS.ProcessEnv, launchEnv: LaunchEnvironment): McpStdioHost {
  const { binary, serveHome, userHomes } = productHost(env);
  const parentEnv = scrubbedParentEnv(env);
  const installed = env === process.env && Object.keys(proxyEnvironmentForChild()).length > 0;
  const overlay = installed ? {} : proxyOverlayForChild(resolveProxyPolicy(launchEnv).policy, env);
  for (const [name, value] of Object.entries(overlay)) {
    if (value === undefined) Reflect.deleteProperty(parentEnv, name);
    else parentEnv[name] = value;
  }
  return {
    parentEnv,
    ...(binary !== undefined && { spawner: binary }),
    systemReadable: MCP_SYSTEM_READABLE,
    serveHome,
    userHomes,
  };
}

/**
 * 組裝點交給 MCP 插件的那一格。
 *
 * @param host - 主機事實，每次包裝才讀（`apply` 一次，重連沿用）。
 * @returns 包裝函式；它在不是 Linux、找不到 spawner、找不到 command、路徑不合規時 reject。沒有 Landlock 由 spawner 以 125 結束，變成連線失敗。
 */
export function createMcpSandboxWrapper(
  host: () => McpSandboxHost = productHost,
): McpSandboxWrapper {
  return async (request) => {
    const { platform, binary, serveHome, userHomes } = host();
    if (platform !== 'linux' || binary === undefined) {
      throw new Error('這台主機沒有沙箱，宣告了 sandbox 的 server 不連線');
    }
    const real = async (path: string): Promise<string> => realpath(path).catch(() => path);
    const homes = await Promise.all(userHomes.map(real));
    const serve = await real(serveHome);
    const forbidden = (path: string): boolean =>
      homes.some((home) => within(path, home)) || within(path, serve) || within(serve, path);
    const declared = async (path: string): Promise<string> => {
      const found = await realpath(resolve(request.cwd ?? '.', path)).catch(() => {
        throw new Error(`sandbox 的路徑不存在：${path}`);
      });
      if (forbidden(found)) throw new Error(`sandbox 不能開這個路徑：${path}`);
      return found;
    };
    const command = await resolveCommand(request);
    const given = [
      command,
      ...(request.cwd === undefined ? [] : [resolve(request.cwd)]),
      ...request.readable,
    ];
    const readable = await Promise.all(given.map(declared));
    const writable = await Promise.all(request.writable.map(declared));
    const system = await Promise.all(
      MCP_SYSTEM_READABLE.map(async (path) => {
        if ((await stat(path).catch(() => undefined)) === undefined) return undefined;
        const found = await real(path);
        return forbidden(found) ? undefined : found;
      }),
    );
    const roots = [...new Set([...system.filter((path) => path !== undefined), ...readable])];
    return {
      command: binary,
      args: [
        '--exec',
        ...roots.flatMap((path) => ['--read', path]),
        ...writable.flatMap((path) => ['--write', path]),
        '--',
        command,
        ...request.args,
      ],
    };
  };
}

/** 開頭是 `#!` 或 ELF magic，`execvp` 不用靠 shell 退回就起得來。讀不到檔頭算不是。 */
async function execsDirectly(path: string): Promise<boolean> {
  const handle = await open(path, 'r').catch(() => undefined);
  if (handle === undefined) return false;
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await handle.read(head, 0, 4, 0);
    const magic = head.subarray(0, bytesRead);
    return magic.subarray(0, 2).equals(SHEBANG) || magic.equals(ELF_MAGIC);
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

/**
 * 沒宣告沙箱的 stdio server 也包 spawner 的 `--guard`：不上沙箱，
 * serve 被硬殺時跟著走。`PR_SET_PDEATHSIG` 綁的是起它的執行緒，stdio transport 在主執行緒上 spawn。
 *
 * command 原樣交給 `execvp`，PATH 與 argv[0] 跟直接起一樣。找不到程式時不包，讓直接起報找不到程式的錯。
 * 開頭不是 `#!` 也不是 ELF 的也不包：出貨的 spawner 是靜態 musl，`execvp` 遇到 ENOEXEC 不退回 `/bin/sh`，
 * 直接起會退回。其他格式（binfmt_misc 之類）只是少一層保護，不會起不來。
 *
 * @param host - 主機事實，每次包裝才讀。
 * @returns 包裝函式；不是 Linux、找不到 spawner、找不到 command、command 開頭看不出是 ELF 或 `#!`（含讀不到檔頭）時回 `undefined`，呼叫端直接起。
 */
export function createMcpGuardWrapper(
  host: () => Pick<McpSandboxHost, 'platform' | 'binary'> = productHost,
): McpGuardWrapper {
  return async (request: McpGuardRequest) => {
    const { platform, binary } = host();
    if (platform !== 'linux' || binary === undefined) return undefined;
    const found = await findCommand(request);
    if (found === undefined || !(await execsDirectly(found))) return undefined;
    return { command: binary, args: ['--guard', '--', request.command, ...request.args] };
  };
}

/**
 * 這台主機包不了 `--guard` 時，serve 起動講的那一句；包得了回 `undefined`。
 */
export function mcpGuardNotice(
  host: Pick<McpSandboxHost, 'platform' | 'binary'> = productHost(),
): string | undefined {
  if (host.platform === 'linux' && host.binary !== undefined) return undefined;
  return '[MCP] 這台主機沒有 spawner：沒宣告 sandbox 的 stdio server 直接起，serve 被硬殺時可能留下孤兒';
}
