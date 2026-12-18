import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { ABSENT_HOST_BRIDGE } from '@nexus/host-bridge';
import type { HostBridge } from '@nexus/host-bridge';

import { createCompositionMcpLink } from './composition-mcp-bridge.js';
import type { CompositionMcpLink } from './composition-mcp-bridge.js';
import { createSessionLogLink } from './composition-session-store.js';
import type { SessionLogLink } from './composition-session-store.js';
import { writeHostPluginsFile } from './host-plugins-file.js';
import type { HostPluginRow } from './host-plugins-file.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { writeKernelTreeFile } from './kernel-tree.js';
import type { LeafTree } from './leaf-tree.js';
import { startPairLeaf } from './pair-leaf.js';
import {
  COMPOSITION_BINARY_NAME,
  findSupervisorBinary,
  HOST_BINARY_NAME,
  HOST_PLUGINS_FILE,
} from './process-launcher.js';
import {
  decodeConversationReport,
  decodeHostReport,
  encodeConversationCommand,
  encodeHostCommand,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
} from './supervisor-protocol.js';
import type { ConversationCommand, ConversationReport, HostReport } from './supervisor-protocol.js';

/** 組合行程環境變數：指到 `nexus-composition` 的路徑；沒設就找監督行程旁邊那一支。 */
export const COMPOSITION_BIN_ENV = 'NEXUS_COMPOSITION_BIN';

/** 宿主環境變數：指到 `nexus-host` 的路徑；沒設就找組合行程旁邊那一支（兩支一起出貨）。 */
export const HOST_BIN_ENV = 'NEXUS_HOST_BIN';

/** 起組合行程到綁好 thread 的每一步（`hello`、`ready`、`bound`）各最多等多久；不是三步加起來的上限。 */
export const COMPOSITION_STARTUP_MS = 30_000;
/** 關 stdin 之後最多等組合行程卸完樹、結束多久，過了就 SIGKILL。 */
export const COMPOSITION_STOP_MS = 15_000;

/** 強制收宿主時，列出所有行程（`ps`）最多等多久；這一步加上送訊號是強制收的全部。 */
export const MCP_COLLECT_MS = 500;

/** 宿主寫回報檔的檔名，在一對的暫存目錄裡（`--mcp-groups-file`）。 */
export const MCP_GROUPS_FILE = 'mcp-groups';

/** 宿主在 `hostStopMs` 內沒收完、被強制收時寫的那一行（開頭）。 */
export const HOST_FORCED = '[宿主] 收尾時限內沒結束，照回報檔收 MCP server 那幾組、SIGKILL 宿主';

/** 強制收時讀不到行程表、一組都沒收時寫的那一行（開頭）；宿主照樣 SIGKILL。 */
export const HOST_PS_FAILED = '[宿主] 讀不到行程表，MCP server 那幾組沒收、SIGKILL 宿主';

/** 用絕對路徑：serve 或 CLI 的 PATH 不一定有 `/bin`。 */
const PS = '/bin/ps';

const NO_GRACE_MS = 0;

export interface CliPairOptions {
  /** 葉子薄層把列掛進去的那棵樹。 */
  readonly tree: LeafTree;
  readonly threadId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly log: (line: string) => void;
  /** 橋斷了、連不上橋時結束這個行程；呼叫之後不再回來。 */
  readonly exit: (code: number) => void | Promise<void>;
  /** `nexus-composition` 的路徑；省略就照 {@link resolveCompositionBinary}。 */
  readonly binary?: string;
  /** `nexus-host` 的路徑；省略就照 {@link resolveHostBinary}。 */
  readonly hostBinary?: string;
  /**
   * 宿主的插件清單（`host-plugins-file.ts` 的 `hostPluginRows`，要帶 `servers` 與 `credentials`）：MCP 的連線在宿主那邊，
   * 葉子只送 server 的名字。
   */
  readonly hostPlugins: readonly HostPluginRow[];
  /**
   * 組合行程寫會話日誌的根（`--session-log-root`）：要等於會話 store 目錄的上一層（新的一次是 `rootDir`，續接是 run 目錄的上一層）。
   * 省略就不收日誌的四個 method，{@link CliPair.sessionLog} 是 `undefined`。
   */
  readonly sessionLogRoot?: string;
  /** 起到綁好每一步最多等多久；省略就是 {@link COMPOSITION_STARTUP_MS}。 */
  readonly startupMs?: number;
  /** 關 stdin 之後最多等組合行程多久；省略就是 {@link COMPOSITION_STOP_MS}。 */
  readonly stopMs?: number;
  /** 關 stdin 之後最多等宿主多久，過了就強制收（{@link CliPair.kill} 那一套）；省略就跟 `stopMs` 一樣。 */
  readonly hostStopMs?: number;
  /** 給宿主的 `--mcp-stop-grace-ms`：縮短它收 MCP server 的梯度（只縮不拉長）；省略就不帶，梯度照宿主預設。 */
  readonly mcpStopGraceMs?: number;
  /** 強制收時讀行程表用的 `ps`；只有測試給別的值。 */
  readonly ps?: string;
  /**
   * 事先建好的出口（{@link createCliPairLinks}）：要在起一對之前就交給組裝的呼叫端給（serve 的 macOS 開發路徑）。
   * 省略就在這裡建，{@link CliPairOptions.sessionLogRoot} 有給才建日誌那一條。
   */
  readonly links?: CliPairLinks;
}

/** 一對的兩個出口：橋接上之前的呼叫會等。 */
export interface CliPairLinks {
  readonly sessionLog: ReturnType<typeof createSessionLogLink> | undefined;
  readonly mcp: CompositionMcpLink;
}

export function createCliPairLinks(sessionLog: boolean): CliPairLinks {
  return {
    sessionLog: sessionLog ? createSessionLogLink() : undefined,
    mcp: createCompositionMcpLink(),
  };
}

export interface CliPair {
  /** 會話日誌交給組合行程寫的出口（{@link CliPairOptions.sessionLogRoot} 有給才有）；橋接上之前的呼叫會等。 */
  readonly sessionLog: SessionLogLink | undefined;
  /** 宿主服務的門面：`mcp/client` 經橋叫組合行程代發，其餘一律 `host_absent`。 */
  readonly hostBridge: HostBridge;
  /**
   * 同時關兩支的 stdin，宿主照自己的梯度收完 MCP server 才結束。組合行程超過 {@link CliPairOptions.stopMs} 就對它那一組送 SIGKILL；
   * 宿主超過 {@link CliPairOptions.hostStopMs} 就照 {@link CliPair.kill} 的順序強制收它。叫幾次都一樣。叫過之後橋斷不再呼叫 `log`、`exit`。
   */
  close(): Promise<void>;
  /**
   * 同步的最後一道，給行程結束（`process` 的 `exit`）時用：`close` 沒收完、橋也沒斷過，就 SIGKILL 組合行程那一組，
   * 照宿主的回報檔 SIGKILL MCP server 那幾組（每台自成一組，不在宿主那一組），再 SIGKILL 宿主、刪暫存目錄，回 `true`。
   * 已經收完或橋斷過回 `false`、什麼都不做。已經收過屍的組長不再送（pid 可能已被重用）。
   */
  kill(): boolean;
}

/**
 * 找 `nexus-composition`：環境變數優先，否則監督行程旁邊（跟 serve 的啟動器同一個位置）。
 *
 * @throws 兩條路都找不到。
 */
export function resolveCompositionBinary(env: NodeJS.ProcessEnv): string {
  const fromEnv = env[COMPOSITION_BIN_ENV];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const supervisor = findSupervisorBinary();
  if (supervisor === undefined) {
    throw new Error(
      `找不到組合行程：${COMPOSITION_BIN_ENV} 沒設，也找不到監督行程（它旁邊才有 ${COMPOSITION_BINARY_NAME}）`,
    );
  }
  return join(dirname(supervisor), COMPOSITION_BINARY_NAME);
}

/** `nexus-host`：環境變數優先，否則組合行程旁邊。 */
export function resolveHostBinary(env: NodeJS.ProcessEnv, compositionBinary: string): string {
  const fromEnv = env[HOST_BIN_ENV];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  return join(dirname(compositionBinary), HOST_BINARY_NAME);
}

/** 宿主的控制通道：這個行程扮監督行程（`hello`、身分表、`synced`），讀 `hello`、`ready`、`config-broken` 等回報。 */
interface CliHost {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<number | null>;
  readonly stderr: string[];
  readonly reports: HostReport[];
  send(command: Parameters<typeof encodeHostCommand>[0]): void;
}

/**
 * 對 `child` 那一組送 SIGKILL：一對都以 `detached` 起、各自是組長，組號就是 pid。
 * 只在 Node 還沒收屍（`exitCode`、`signalCode` 都還是 `null`）時送：收過屍之後組可能已經空了、pid 可能已被別的行程拿去用。
 */
function killGroup(child: ChildProcessWithoutNullStreams): void {
  const pid = child.pid;
  if (pid === undefined || pid <= 1) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // ESRCH：整組都不在了。
  }
}

/**
 * 回報檔裡哪幾組還能送：組長（pid 等於組號）還在 `ps` 裡（活著或是殭屍），而且它的父行程是宿主。
 * 宿主還沒收屍的組長，pid 不會被別人拿去用；不是宿主的子行程（宿主已經收過、號碼被重用）就不送。
 *
 * @param groups 回報檔的內容，一行一個組號。
 * @param processes `ps -A -o pid=,ppid=` 的輸出。
 */
export function mcpGroupsToKill(groups: string, processes: string, hostPid: number): number[] {
  const parents = new Map<number, number>();
  for (const line of processes.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
    if (pid !== undefined && ppid !== undefined) parents.set(pid, ppid);
  }
  return groups
    .split('\n')
    .map(Number)
    .filter((pgid) => Number.isInteger(pgid) && pgid > 1 && parents.get(pgid) === hostPid);
}

/** @returns `ps` 跑不起來時的原因；其餘（含回報檔還不存在）是 `undefined`。 */
function killMcpGroups(
  host: ChildProcessWithoutNullStreams,
  file: string,
  ps: string,
): string | undefined {
  const hostPid = host.pid;
  if (hostPid === undefined || host.exitCode !== null || host.signalCode !== null) return undefined;
  let groups: string;
  try {
    groups = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  let processes: string;
  try {
    processes = execFileSync(ps, ['-A', '-o', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: MCP_COLLECT_MS,
    });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  for (const pgid of mcpGroupsToKill(groups, processes, hostPid)) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // ESRCH：那一組已經不在。
    }
  }
  return undefined;
}

function spawnHost(binary: string, args: readonly string[], env: NodeJS.ProcessEnv): CliHost {
  const child: ChildProcessWithoutNullStreams = spawn(binary, [...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    detached: true,
  });
  const stderr: string[] = [];
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  const reports: HostReport[] = [];
  let pending: Buffer = Buffer.alloc(0);
  child.stdout.on('data', (chunk: Buffer) => {
    const taken = takeFrames(Buffer.concat([pending, chunk]));
    pending = taken.rest;
    for (const payload of taken.frames) reports.push(decodeHostReport(payload));
  });
  // 宿主先結束時寫 stdin 會是 EPIPE；`exited` 自己會回報，這裡不讓它變成未處理的錯誤。
  child.stdin.on('error', () => undefined);
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', (error) => {
      stderr.push(error.message);
      resolve(null);
    });
    child.once('exit', (code) => resolve(code));
  });
  return {
    child,
    exited,
    stderr,
    reports,
    send: (command) => {
      child.stdin.write(frame(encodeHostCommand(command)));
    },
  };
}

/**
 * 起一對加宿主：先起宿主（這個行程扮它的監督行程）、起組合行程（帶 `--host-socket`，身分表登記它的 pid 與 token）、
 * 這個行程連橋當葉子、綁 thread；回來時橋上已經 `attach`，之後讀清單的 `v2` 列經橋送進內核，MCP 經橋由組合行程在宿主上代發，
 * 會話日誌由組合行程寫。
 *
 * 結束時的收法（#2568）：這個行程死 → 兩個子行程的 stdin 讀到 EOF，組合行程先對葉子發 `dispose` 再結束、宿主刪掉 socket 結束；
 * 組合行程死 → 橋斷，葉子讓這個行程以 70 結束；宿主死 → 組合行程退避重連，MCP 呼叫以 `host_lost` 結算，對話不斷。
 *
 * 兩個子行程都以 `detached` 起、各自一個行程組：終端按 Ctrl-C 只打到這個行程，由它照順序收（先收自己、日誌還寫得進組合行程，再收一對）；
 * 代價是 Ctrl-Z 停住這個行程時一對照跑。宿主起的 MCP server 每台自成一組（不在宿主那一組），宿主把還沒收屍的組號寫進暫存目錄的
 * {@link MCP_GROUPS_FILE}；宿主正常結束前自己照梯度收完它們，宿主卡住時這裡照那個檔收。
 *
 * @throws 起不來、`hello`／`ready`／`bound` 任一步在 `startupMs` 內等不到、宿主的插件清單壞了，或子行程在綁好之前結束——訊息附該行程的 stderr。
 */
export async function startCliPair(options: CliPairOptions): Promise<CliPair> {
  const { tree, threadId, env, log } = options;
  const startupMs = options.startupMs ?? COMPOSITION_STARTUP_MS;
  const stopMs = options.stopMs ?? COMPOSITION_STOP_MS;
  const hostStopMs = options.hostStopMs ?? stopMs;
  const compositionBinary = options.binary ?? resolveCompositionBinary(env);
  const hostBinary = options.hostBinary ?? resolveHostBinary(env, compositionBinary);
  if (!existsSync(hostBinary)) {
    throw new Error(
      `找不到宿主：${HOST_BIN_ENV} 沒設，也找不到組合行程旁邊的 ${HOST_BINARY_NAME}（${hostBinary}）`,
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'nxc-'));
  const treeFile = join(dir, 'tree.json');
  writeKernelTreeFile(treeFile);
  const pluginsFile = join(dir, HOST_PLUGINS_FILE);
  writeHostPluginsFile(pluginsFile, options.hostPlugins);
  const groupsFile = join(dir, MCP_GROUPS_FILE);
  const pairSocket = join(dir, 'pair.sock');
  const hostSocket = join(dir, 'host.sock');
  const token = randomBytes(16).toString('hex');

  let stopped = false;
  let closing: Promise<void> | undefined;
  const quiet =
    <A extends unknown[]>(run: (...args: A) => void | Promise<void>) =>
    (...args: A): void | Promise<void> =>
      closing === undefined ? run(...args) : undefined;

  const host = spawnHost(
    hostBinary,
    [
      '--plugins',
      pluginsFile,
      '--mcp-composition-only',
      '--mcp-groups-file',
      groupsFile,
      ...(options.mcpStopGraceMs === undefined
        ? []
        : ['--mcp-stop-grace-ms', String(options.mcpStopGraceMs)]),
      '--socket',
      hostSocket,
    ],
    env,
  );
  let hostStopped = false;
  void host.exited.then((code) => {
    hostStopped = true;
    if (closing === undefined) {
      log(
        `[宿主] 結束了（${String(code)}）：這一次之後的 MCP 呼叫會失敗：${host.stderr.join('').trim()}`,
      );
    }
  });
  const child: ChildProcessWithoutNullStreams = spawn(
    compositionBinary,
    [
      '--socket',
      join(dir, 'front.sock'),
      '--pair-socket',
      pairSocket,
      '--leaf-socket',
      join(dir, 'leaf.sock'),
      '--tree',
      treeFile,
      '--host-socket',
      hostSocket,
      ...(options.sessionLogRoot === undefined
        ? []
        : ['--session-log-root', options.sessionLogRoot]),
    ],
    { stdio: ['pipe', 'pipe', 'pipe'], env, detached: true },
  );
  const stderr: string[] = [];
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  const reports: ConversationReport['type'][] = [];
  let pending: Buffer = Buffer.alloc(0);
  child.stdout.on('data', (chunk: Buffer) => {
    const taken = takeFrames(Buffer.concat([pending, chunk]));
    pending = taken.rest;
    for (const payload of taken.frames) reports.push(decodeConversationReport(payload).type);
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', (error) => {
      stderr.push(error.message);
      resolve(null);
    });
    child.once('exit', (code) => resolve(code));
  });
  void exited.then(() => {
    stopped = true;
  });
  const send = (command: ConversationCommand): void => {
    child.stdin.write(frame(encodeConversationCommand(command)));
  };
  let settled = false;
  const forceHost = (): string | undefined => {
    const failure = killMcpGroups(host.child, groupsFile, options.ps ?? PS);
    killGroup(host.child);
    if (failure !== undefined) log(`${HOST_PS_FAILED}（${failure}）`);
    return failure;
  };
  const stop = async (): Promise<void> => {
    child.stdin.end();
    host.child.stdin.end();
    const compositionTimer = setTimeout(() => killGroup(child), stopMs);
    const hostTimer = setTimeout(() => {
      if (forceHost() === undefined) log(`${HOST_FORCED}（${String(hostStopMs)} 毫秒）`);
    }, hostStopMs);
    try {
      await Promise.all([exited, host.exited]);
    } finally {
      clearTimeout(compositionTimer);
      clearTimeout(hostTimer);
      rmSync(dir, { recursive: true, force: true });
    }
    settled = true;
  };
  const diagnose = (): string => {
    const hostText = host.stderr.join('').trim();
    return `${stderr.join('').trim()}${hostText === '' ? '' : `\n宿主：${hostText}`}`;
  };
  const until = async (what: string, seen: () => boolean) => {
    const deadline = Date.now() + startupMs;
    while (!seen()) {
      const broken = host.reports.find((report) => report.type === 'config-broken');
      if (broken !== undefined) throw new Error(`宿主的插件清單壞了：${broken.reason}`);
      if (hostStopped && !host.reports.some((report) => report.type === 'ready')) {
        throw new Error(`宿主在${what}之前結束了：${diagnose()}`);
      }
      if (stopped) throw new Error(`組合行程在${what}之前結束了：${diagnose()}`);
      if (Date.now() > deadline) throw new Error(`等不到${what}：${diagnose()}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const compositionSaw = (type: ConversationReport['type']) => () => reports.includes(type);

  const { sessionLog, mcp } =
    options.links ?? createCliPairLinks(options.sessionLogRoot !== undefined);
  let attached = false;
  try {
    host.send({ type: 'hello', version: PROTOCOL_VERSION });
    await until('宿主的 hello', () => host.reports.some((report) => report.type === 'hello'));
    await until('宿主的 ready', () => host.reports.some((report) => report.type === 'ready'));
    if (child.pid === undefined) throw new Error(`組合行程起不來：${diagnose()}`);
    host.send({
      type: 'grant',
      pid: child.pid,
      generation: 1,
      token,
      role: 'composition',
      thread: threadId,
    });
    host.send({ type: 'synced' });
    send({ type: 'hello', version: PROTOCOL_VERSION, token, modelRequests: 0 });
    await until('組合行程的 hello', compositionSaw('hello'));
    send({ type: 'leaf', pid: process.pid });
    await startPairLeaf({
      socketPath: pairSocket,
      control: {
        bind: () => {
          attached = true;
          return Promise.resolve({ ok: true });
        },
        get attached() {
          return attached;
        },
        isIdle: () => closing !== undefined,
        stopAdmission: () => undefined,
      },
      kernel: (report, commit, take) =>
        createKernelLeaf(tree, report, commit, quiet(log), undefined, take),
      ...(sessionLog !== undefined && { sessionLog }),
      mcp,
      log: quiet(log),
      exit: quiet((code) => {
        settled = true;
        rmSync(dir, { recursive: true, force: true });
        return options.exit(code);
      }),
      graceMs: NO_GRACE_MS,
    });
    await until('組合行程的 ready', compositionSaw('ready'));
    send({ type: 'bind', threadId });
    await until('組合行程的 bound', compositionSaw('bound'));
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    close: () => (closing ??= stop()),
    kill: () => {
      if (settled) return false;
      killGroup(child);
      forceHost();
      rmSync(dir, { recursive: true, force: true });
      return true;
    },
    sessionLog,
    hostBridge: mcp.bridge(ABSENT_HOST_BRIDGE),
  };
}
