/**
 * serve 的啟動器：
 * `per-thread` 時把這個行程 `process.execve` 換成監督行程 `nexus-supervisor`，由它起前台（`front-process.ts`）與每條 thread 的
 * 對話行程（`conversation-process.ts`）。
 *
 * - **沒有單行程模式**：出貨的 `serve` 只起 `per-thread`，macOS 原生走組合模式。旗標或 `#settings/process-model` 那一列寫著 `single`、
 *   那一列被停用或不在、疊層或那一列寫壞了，一律拒絕啟動，不換成別的模式。行程內起單一 server 只給測試、`bench`、`measure` 與 `eval`
 *   （`serve-in-process.ts`，不進出貨的產物）。
 * - **模式**：看 `#settings/process-model` 那一列；`--process-model per-thread` 不改那一列的判斷，只是 macOS 上不走組合模式那條路。那一列只疊層、不載模組（`composeDefaultEntries`）。
 *   印用法、版本、設定的那幾個旗標不解模式，直接交給 `runServe`。
 * - **只在 Linux**：監督行程靠 signalfd、`/proc` 與 `PR_SET_PDEATHSIG`。其他平台旗標明講 `per-thread` 就拋。
 * - **兩邊的 leader 都是 node**：`process.execPath` 加上 `process.execArgv`（對話行程的拿掉 inspector 旗標，
 *   {@link childExecArgv}）再接入口檔，所以開發時（tsx 的 loader 在 execArgv 裡）與裝好的 `lib/*.js` 走同一條路。
 *   入口檔的副檔名跟這個模組一樣。
 * - **旗標分兩份**：前台拿除了 `--process-model` 以外的全部；對話行程只拿 {@link CONVERSATION_FLAGS} 那幾個，它不聽 port、不印網址。
 * - **對話行程的寫根**：{@link conversationWriteRoots} 解出對話行程准寫的目錄（建好），各帶一個 `--conversation-write`；監督行程在 exec 之前
 *   替每個對話行程上一份只管寫的 Landlock，另給它自己的暫存目錄當 `TMPDIR`。
 * - **PDEATHSIG 不能在 exec 時被清掉**：監督行程替前台與對話行程設了 `PR_SET_PDEATHSIG`，exec 帶 setuid、setgid 或
 *   file capabilities 的執行檔時核心會清掉它（prctl(2)），監督行程被 SIGKILL 時就會留下孤兒。所以 node 與監督行程本身都不能帶
 *   setuid／setgid 位元，非 root 時 node 也不能帶任何 capability（從 `/proc/self/status` 的 `CapPrm` 看：這個行程跑的就是同一支
 *   node）。帶了就拋，不起。
 *
 * @module
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { sessionPersistenceConfigSchema, type AgentLoopKind } from '@nexus/core';

import {
  HARNESS_ATTACHMENTS_DIR_NAME,
  HARNESS_CACHE_DIR_NAME,
  resolveHarnessHome,
} from './harness-home.js';
import { CREDENTIALS_FILE } from './credentials.js';
import {
  hostMcpApprovals,
  hostMcpServers,
  type HostMcpServer,
  writeMcpApprovalFile,
} from './host-mcp-servers.js';
import { mcpStdioHost } from './mcp-sandbox.js';
import {
  hostPluginRows,
  writeHostPluginsFile,
  type HostMcpNames,
  type HostPluginRow,
} from './host-plugins-file.js';
import { findNativeBinary } from './native-binary.js';
import { loadLaunchEnv, processLaunchEnv, type LaunchEnvironment } from './launch-env.js';
import { KERNEL_TREE_FILE, writeKernelTreeFile } from './kernel-tree.js';
import { composeDefaultEntries, SESSION_PERSISTENCE_ENTRY_NAME } from './plugin-config.js';
import { liveModelConfigSchema } from '@nexus/model';
import { threadCapacityConfigSchema } from './settings/thread-capacity.js';
import type { ConfigEntry } from './plugin-config.js';
import {
  compositionModeOn,
  PROCESS_MODEL_ENTRY_NAME,
  processModelConfigSchema,
} from './settings/process-model.js';
import {
  resolveToolResultStashRoot,
  TOOL_RESULT_STASH_ENTRY_NAME,
  toolResultStashConfigSchema,
} from './settings/tool-result-stash.js';
import { resolveThreadRootsBase } from './thread-roots.js';
import type { ProcessModel, ProcessModelConfig } from './settings/process-model.js';

/** 產物裡監督行程的位置，相對於往上找到的那一層，同 spawner 的 `SPAWNER_PATH`。 */
export const SUPERVISOR_PATH = 'native/nexus-supervisor';

/**
 * per-thread 時監督行程起的兩支入口，跟這個模組在同一個目錄（{@link sibling}）。產物裡要有 `lib/<名字>.js`：
 * manifest 的 `exports` 列著它們，`build:lib` 才編得出來（`smoke-built-bin` 與 `verify-packed-install` 照這兩個名字查）。
 */
export const PER_THREAD_ENTRIES = {
  front: 'front-process',
  conversation: 'conversation-process',
} as const;

/** 前台入口的第一個參數：回答是核准時先告訴組合行程（`front-wire.ts`）。{@link supervisorLaunch} 在組合行程有會話日誌根時帶它。 */
export const RECORD_APPROVALS_ARG = '--record-approvals';

/** 把 {@link RECORD_APPROVALS_ARG} 從前台的參數裡拿掉，剩下的是 serve 的旗標。 */
export function takeFrontArgv(argv: readonly string[]): {
  readonly argv: readonly string[];
  readonly recordApprovals: boolean;
} {
  const recordApprovals = argv[0] === RECORD_APPROVALS_ARG;
  return { argv: recordApprovals ? argv.slice(1) : argv, recordApprovals };
}

/** 宿主執行檔的檔名，跟監督行程放在同一個目錄（同一個 Cargo workspace 編出來）。 */
export const HOST_BINARY_NAME = 'nexus-host';

/** 組合行程的檔名，跟監督行程放在同一個目錄；{@link ProcessModelConfig.composition} 開著才用。 */
export const COMPOSITION_BINARY_NAME = 'nexus-composition';

/** 宿主的插件清單在 home 底下的檔名。有宿主就一律傳給它：檔不在，宿主照常起、不掛插件，放了檔要等宿主重起才讀到。 */
export const HOST_PLUGINS_FILE = 'host-plugins.json';

/** 對話行程的 socket 放在 home 底下這個目錄（監督行程建成 0700）。 */
export const SUPERVISOR_RUN_DIR = 'run';

/** 監督行程的稽核紀錄（JSONL，只追加）在 home 底下的檔名。 */
// session-file-exempt: 監督行程的稽核檔，不是會話日誌
export const SUPERVISOR_AUDIT_FILE = 'supervisor-audit.jsonl';

/** 對話行程也要的 serve 旗標：決定組裝與落盤的那幾個。其餘（port、網址、壓縮、信任的 Host）只歸前台。 */
export const CONVERSATION_FLAGS = [
  'live',
  'patch',
  'workspace',
  'sandbox',
  'session-log',
  'agent-loop',
  'goal-driver',
  'no-goal-driver',
] as const;

/** 只歸啟動器、不往下傳的旗標。 */
const LAUNCHER_FLAGS = ['process-model'] as const;

/** 這些旗標在時不解行程模型：只印東西就結束，不起 server。 */
const PRINT_ONLY_FLAGS = [
  'help',
  'version',
  'dump-config',
  'dump-config-schema',
  'dump-default-config',
] as const;

/** 一個 serve 旗標收不收值，跟 `serve-run.ts` 的 `parseServeArgs` 同一張表（`process-launcher.test.ts` 掃原始碼比對）。 */
export const SERVE_FLAG_TAKES_VALUE: Readonly<Record<string, boolean>> = {
  live: false,
  patch: true,
  workspace: true,
  sandbox: true,
  'session-log': true,
  'agent-loop': true,
  port: true,
  host: true,
  'tls-cert': true,
  'tls-key': true,
  'trusted-host': true,
  'public-url': true,
  'unix-socket': true,
  'socket-group': true,
  compression: true,
  'compression-level': true,
  'compression-threshold': true,
  'goal-driver': false,
  'no-goal-driver': false,
  'dump-config': false,
  'dump-config-schema': false,
  'dump-default-config': false,
  help: false,
  version: false,
  'process-model': true,
};

/** 照旗標名切開 serve 的 argv；每一段保留原本的寫法（`--a b` 或 `--a=b`）。 */
function flagGroups(argv: readonly string[]): { readonly name: string; readonly raw: string[] }[] {
  const { tokens } = parseArgs({
    args: [...argv],
    options: Object.fromEntries(
      Object.entries(SERVE_FLAG_TAKES_VALUE).map(([name, takesValue]) => [
        name,
        { type: takesValue ? 'string' : 'boolean', multiple: true },
      ]),
    ),
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const groups: { name: string; raw: string[] }[] = [];
  for (const token of tokens) {
    if (token.kind === 'option') {
      const raw = [token.rawName];
      if (token.value !== undefined) {
        if (token.inlineValue === true) raw[0] = `${token.rawName}=${token.value}`;
        else raw.push(token.value);
      }
      groups.push({ name: token.name, raw });
    } else if (token.kind === 'positional') {
      groups.push({ name: '', raw: [token.value] });
    }
  }
  return groups;
}

/**
 * 把 serve 的 argv 分給前台與對話行程。
 *
 * @returns `front`：拿掉 {@link LAUNCHER_FLAGS} 之後的全部；`conversation`：只留 {@link CONVERSATION_FLAGS}。
 */
export function splitServeArgv(argv: readonly string[]): {
  readonly front: readonly string[];
  readonly conversation: readonly string[];
} {
  const groups = flagGroups(argv);
  const keep = (names: readonly string[]) =>
    groups.filter((group) => names.includes(group.name)).flatMap((group) => group.raw);
  return {
    front: groups
      .filter((group) => !(LAUNCHER_FLAGS as readonly string[]).includes(group.name))
      .flatMap((group) => group.raw),
    conversation: keep(CONVERSATION_FLAGS),
  };
}

/** 這次啟動的旗標是不是只印東西（用法、版本、設定）。 */
export function isPrintOnly(argv: readonly string[]): boolean {
  return flagGroups(argv).some((group) =>
    (PRINT_ONLY_FLAGS as readonly string[]).includes(group.name),
  );
}

/** 疊完的清單上 `#settings/process-model` 那一列的設定；沒有那一列或關掉了回 schema 的預設（`serve` 另外拒絕這兩種）。 */
export function processModelSetting(entries: readonly ConfigEntry[]): ProcessModelConfig {
  const found = entries.find(
    (entry) => entry.name === PROCESS_MODEL_ENTRY_NAME && entry.disabled !== true,
  );
  const parsed = processModelConfigSchema.safeParse(found?.config ?? {});
  if (!parsed.success) {
    throw new Error(
      `${PROCESS_MODEL_ENTRY_NAME}${found?.id === undefined ? '' : `（id: ${found.id}）`}的設定不合：${parsed.error.issues
        .map(
          (issue) =>
            `${issue.path.join('.')} ${issue.path[0] === 'mode' ? '只收 per-thread' : issue.message}`,
        )
        .join('；')}`,
    );
  }
  return parsed.data;
}

/** `#settings/thread-capacity` 交給監督行程的那幾格，見 {@link supervisorThreadCapacity}。 */
export interface SupervisorThreadCapacity {
  /** `--idle-ms`（`0` 是不照時間收）。 */
  readonly idleMs: number;
  /** `--capacity`；省略是監督行程照記憶體算。 */
  readonly capacity?: number;
  /** `--warm`；省略是監督行程的預設。 */
  readonly warm?: number;
  /** `--read-only-idle-ms`（`0` 是不照時間收）；省略是監督行程的預設。 */
  readonly readOnlyIdleMs?: number;
}

/**
 * 疊完的清單上 `#settings/thread-capacity` 交給監督行程的值：`idleEvictAfterMs` 當 `--idle-ms`，有寫的 `maxProcesses`、`warmProcesses`、
 * `readOnlyIdleEvictAfterMs` 當 `--capacity`、`--warm`、`--read-only-idle-ms`（沒寫的不交，照監督行程的）。
 * 落盤那一列（`@nexus/core/session-persistence`）關著、不在或設定驗不過時 `idleMs` 是 `0`：對話行程不會掛上它（驗不過的列 `loadPluginConfig` 標成停用），
 * 收掉的行程不留日誌，同行程內的 server 沒落盤時不逐出。
 * `maxThreads` 不交：那是行程內的 server 數 thread 的上限，出廠 500 當成對話行程數交給小容器會 OOM。
 *
 * @throws 這一列寫壞了（不論落盤開關）：由啟動器報，不讓前台起不來、被監督行程一直重起。
 */
export function supervisorThreadCapacity(
  entries: readonly ConfigEntry[],
): SupervisorThreadCapacity {
  const found = entries.find((entry) => entry.name === THREAD_CAPACITY_ENTRY_NAME);
  const parsed = threadCapacityConfigSchema.safeParse(found?.config ?? {});
  if (!parsed.success) {
    throw new Error(
      `${THREAD_CAPACITY_ENTRY_NAME} 的設定不合：${parsed.error.issues.map((issue) => issue.message).join('；')}`,
    );
  }
  const persisted = persistenceRowMounted(entries);
  const { maxProcesses, warmProcesses, readOnlyIdleEvictAfterMs } = parsed.data;
  return {
    idleMs: persisted ? parsed.data.idleEvictAfterMs : 0,
    ...(maxProcesses !== undefined && { capacity: maxProcesses }),
    ...(warmProcesses !== undefined && { warm: warmProcesses }),
    ...(readOnlyIdleEvictAfterMs !== undefined && { readOnlyIdleMs: readOnlyIdleEvictAfterMs }),
  };
}

/**
 * 對話行程掛不掛得上落盤：有一列 `@nexus/core/session-persistence` 啟用而且設定驗得過（驗不過的列 `loadPluginConfig` 標成停用）。
 * 任何一列符合就算，同 `startupEntryMounted`；那邊比的是插件名，別的模組叫這個名字的列 `resolveEntryModule` 不掛，兩邊答案才一致。
 */
function persistenceRowMounted(entries: readonly ConfigEntry[]): boolean {
  return entries.some(
    (entry) =>
      entry.name === SESSION_PERSISTENCE_ENTRY_NAME &&
      entry.disabled !== true &&
      sessionPersistenceConfigSchema.safeParse(entry.config ?? {}).success,
  );
}

/**
 * `live-model` 那一列的模型請求並行上限（`maxConcurrentRequests`）與排隊上限（`maxWaitMs`），交給監督行程數全機（`--model-requests`、
 * `--model-request-wait-ms`）。per-thread 下對話行程不看自己讀到的這兩格，只照監督行程 `hello` 給的上限：啟動器在這裡讀一次，前後起的對話行程才不會各讀到不同的值。
 * 沒設上限（出廠）是 `undefined`；那一列寫壞了也是 `undefined`，交給 `runServe` 照行程內 server 的規則報（帶 `--live` 起不來，沒帶只印警告）。
 */
export function modelRequestLimit(
  entries: readonly ConfigEntry[],
): { readonly limit: number; readonly waitMs: number } | undefined {
  const found = entries.find((entry) => entry.name === LIVE_MODEL_ENTRY_NAME);
  const parsed = liveModelConfigSchema.safeParse(found?.config ?? {});
  if (!parsed.success || parsed.data.maxConcurrentRequests === undefined) return undefined;
  return { limit: parsed.data.maxConcurrentRequests, waitMs: parsed.data.maxWaitMs };
}

const THREAD_CAPACITY_ENTRY_NAME = '#settings/thread-capacity';
const LIVE_MODEL_ENTRY_NAME = '@nexus/plugin-model-live';

/** 從這個模組往上找產物裡的監督行程；找法與舊位置報錯見 {@link findNativeBinary}。 */
export function findSupervisorBinary(from = fileURLToPath(import.meta.url)): string | undefined {
  return findNativeBinary(from, SUPERVISOR_PATH);
}

/** 啟動器讀外界的縫，只給測試用。 */
export interface PdeathsigProbe {
  /** 檔案的 mode（`stat` 的 `mode`）。 */
  readonly modeOf: (path: string) => number;
  /** `/proc/self/status` 的內容；讀不到回 `undefined`。 */
  readonly selfStatus: () => string | undefined;
  readonly uid: number | undefined;
}

const realProbe: PdeathsigProbe = {
  modeOf: (path) => statSync(path).mode,
  selfStatus: () => {
    try {
      return readFileSync('/proc/self/status', 'utf8');
    } catch {
      return undefined;
    }
  },
  uid: process.getuid?.(),
};

/**
 * 會讓 `PR_SET_PDEATHSIG` 在 exec 時被清掉的情形（見檔頭）。
 *
 * @returns 每一條是一句原因；空的是沒有。
 */
export function pdeathsigHazards(
  binaries: readonly { readonly label: string; readonly path: string }[],
  probe: PdeathsigProbe = realProbe,
): string[] {
  const hazards: string[] = [];
  for (const { label, path } of binaries) {
    const mode = probe.modeOf(path);
    if ((mode & 0o4000) !== 0) hazards.push(`${label} ${path} 帶 setuid 位元`);
    if ((mode & 0o2000) !== 0) hazards.push(`${label} ${path} 帶 setgid 位元`);
  }
  if (probe.uid !== 0) {
    const permitted = /^CapPrm:\s*([0-9a-f]+)$/mu.exec(probe.selfStatus() ?? '')?.[1];
    if (permitted !== undefined && BigInt(`0x${permitted}`) !== 0n) {
      hazards.push(
        `node 這個行程帶著 capability（/proc/self/status 的 CapPrm 是 ${permitted}）：執行檔帶 file capabilities（例如 setcap cap_net_bind_service），或繼承了 ambient capability`,
      );
    }
  }
  return hazards;
}

export interface SupervisorLaunch {
  readonly file: string;
  /** 不含 argv[0]。 */
  readonly args: readonly string[];
}

export interface SupervisorLaunchInput {
  readonly supervisor: string;
  /** 宿主執行檔；省略就不起宿主。 */
  readonly host?: string;
  readonly home: string;
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly frontEntry: string;
  readonly conversationEntry: string;
  readonly serveArgv: readonly string[];
  /** 組合行程寫會話日誌的根（`--composition-arg --session-log-root`）；要 {@link SupervisorLaunchInput.composition} 也有給才帶。 */
  readonly sessionLogRoot?: string;
  /** 帶 `--composition-arg --approval-ledger`；要 {@link SupervisorLaunchInput.sessionLogRoot} 也有給才帶。 */
  readonly approvalLedger?: boolean;
  /** 每台 MCP 的核准設定檔（`writeMcpApprovalFile`；`--composition-arg --mcp-approval`）；要 {@link SupervisorLaunchInput.sessionLogRoot} 也有給才帶。落盤沒掛時啟動器不給。 */
  readonly mcpApprovalFile?: string;
  /** 對話行程閒置多久收掉（毫秒，`0` 不收）；省略用監督行程的預設。 */
  readonly idleMs?: number;
  /** 傳給 `--capacity`：同時活著的對話行程數上限；省略是監督行程照記憶體算。 */
  readonly capacity?: number;
  /** 傳給 `--warm`：預熱池大小；省略用監督行程的預設。 */
  readonly warm?: number;
  /** 傳給 `--read-only-idle-ms`：只讀開啟的對話行程閒置多久收掉（毫秒，`0` 不收）；省略用監督行程的預設。 */
  readonly readOnlyIdleMs?: number;
  /** 傳給 `--start-timeout-ms`：對話行程（成對的是組合行程）從起到回 `ready` 的上限（毫秒，`0` 不判）；省略用監督行程的預設。 */
  readonly startTimeoutMs?: number;
  /** 組合行程執行檔的路徑；給了就帶 `--composition`，省略就不帶。 */
  readonly composition?: string;
  /** 全機的模型請求並行上限與排隊上限（毫秒），見 {@link modelRequestLimit}；省略就不帶，監督行程不限。 */
  readonly modelRequests?: { readonly limit: number; readonly waitMs: number };
  /** 對話行程的寫根（{@link conversationWriteRoots}），各帶一個 `--conversation-write`；省略或空的就不帶，監督行程不上 Landlock。 */
  readonly conversationWrite?: readonly string[];
  /** `--workspace` 的目錄（{@link sharedWriteRoot}）：帶 `--shared-write`，只有舊 thread 的行程多拿這一處的寫權。 */
  readonly sharedWrite?: string;
  /**
   * 組合行程的期望樹檔（{@link KERNEL_TREE_FILE}，宿主提供的服務）。`--composition-arg --tree` 要 {@link SupervisorLaunchInput.composition} 也有給才帶；
   * `--kernel` 只看這一欄，所以只在 `composition` 有給時給它，否則對話行程沒有 `--pair-socket`、起不來。
   */
  readonly kernelTree?: { readonly file: string };
}

/** 值可以分開寫成下一個參數的 inspector 旗標。 */
const INSPECTOR_FLAGS_WITH_VALUE = new Set([
  '--inspect-port',
  '--debug-port',
  '--inspect-publish-uid',
]);

/**
 * 交給對話行程的 `execArgv`：拿掉 inspector 的旗標（`--inspect*`、`--debug-port`），其餘照原樣。前台照原樣拿：啟動器
 * `execve` 成監督行程之後，帶 `--inspect` 起 serve 時能接上的只剩前台。對話行程也帶上的話，第二個起來的就印「address already in use」、
 * 沒有 inspector 照跑。純函式。
 */
export function childExecArgv(execArgv: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < execArgv.length; index += 1) {
    const arg = execArgv[index]!;
    if (INSPECTOR_FLAGS_WITH_VALUE.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith('--inspect') || arg.startsWith('--debug-port')) continue;
    kept.push(arg);
  }
  return kept;
}

/** 監督行程的命令列（見 `harness/native/sandbox-spawner/README.md`〈監督行程〉）。純函式。 */
export function supervisorLaunch(input: SupervisorLaunchInput): SupervisorLaunch {
  const { front, conversation } = splitServeArgv(input.serveArgv);
  const each = (flag: string, values: readonly string[]) =>
    values.flatMap((value) => [flag, value]);
  const logRoot = input.composition === undefined ? undefined : input.sessionLogRoot;
  const ledger = logRoot !== undefined && input.approvalLedger === true;
  return {
    file: input.supervisor,
    args: [
      '--run-dir',
      join(input.home, SUPERVISOR_RUN_DIR),
      '--audit',
      join(input.home, SUPERVISOR_AUDIT_FILE),
      ...(input.idleMs === undefined ? [] : ['--idle-ms', String(input.idleMs)]),
      ...(input.capacity === undefined ? [] : ['--capacity', String(input.capacity)]),
      ...(input.warm === undefined ? [] : ['--warm', String(input.warm)]),
      ...(input.readOnlyIdleMs === undefined
        ? []
        : ['--read-only-idle-ms', String(input.readOnlyIdleMs)]),
      ...(input.startTimeoutMs === undefined
        ? []
        : ['--start-timeout-ms', String(input.startTimeoutMs)]),
      ...(input.host === undefined
        ? []
        : [
            '--host',
            input.host,
            ...each('--host-arg', ['--plugins', join(input.home, HOST_PLUGINS_FILE)]),
          ]),
      ...(input.modelRequests === undefined
        ? []
        : [
            '--model-requests',
            String(input.modelRequests.limit),
            '--model-request-wait-ms',
            String(input.modelRequests.waitMs),
          ]),
      ...each('--conversation-write', input.conversationWrite ?? []),
      ...(input.sharedWrite === undefined ? [] : ['--shared-write', input.sharedWrite]),
      ...(input.composition === undefined ? [] : ['--composition', input.composition]),
      ...(input.composition === undefined || input.kernelTree === undefined
        ? []
        : each('--composition-arg', ['--tree', input.kernelTree.file])),
      ...(logRoot === undefined ? [] : each('--composition-arg', ['--session-log-root', logRoot])),
      ...(ledger ? each('--composition-arg', ['--approval-ledger']) : []),
      ...(logRoot === undefined || input.mcpApprovalFile === undefined
        ? []
        : each('--composition-arg', ['--mcp-approval', input.mcpApprovalFile])),
      '--front',
      input.execPath,
      ...each('--front-arg', [
        ...input.execArgv,
        input.frontEntry,
        ...(logRoot === undefined ? [] : [RECORD_APPROVALS_ARG]),
        ...front,
      ]),
      '--conversation',
      input.execPath,
      ...each('--conversation-arg', [
        ...childExecArgv(input.execArgv),
        input.conversationEntry,
        ...conversation,
        ...(input.kernelTree === undefined ? [] : ['--kernel']),
        ...(logRoot === undefined ? [] : ['--composition-session-log']),
      ]),
    ],
  };
}

export interface ConversationWriteRootsInput {
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** 疊完的清單：讀 `tool-result-stash` 那一列的 `root`。 */
  readonly entries: readonly ConfigEntry[];
  /** 會話日誌的根（`resolveSessionLogDir`）；解不出來是 `undefined`。 */
  readonly sessionLog: string | undefined;
}

/**
 * 對話行程准寫的目錄，起監督行程之前建好（0700、遞迴）：核心的規則以已存在的目錄為單位，對話行程在 home 那一層沒有寫權，
 * 自己建不出這幾個目錄。
 * home 那一層本身不在裡面：稽核檔、憑證、插件變更紀錄、設定雜湊的鑰匙都在那一層，對話行程寫不到。
 *
 * `tool-result-stash` 那一列寫壞了（設定不合、`root` 不是絕對路徑）就用預設的根：前台與對話行程起動時照樣會報同一個錯。
 * 建不出來的目錄不列（同會話日誌的根解不出來不擋啟動）：對話行程寫那裡時被拒，跟建不出來時一樣失敗。
 */
export function conversationWriteRoots(input: ConversationWriteRootsInput): string[] {
  const stashEntry = input.entries.find(
    (entry) => entry.name === TOOL_RESULT_STASH_ENTRY_NAME && entry.disabled !== true,
  );
  const parsed = toolResultStashConfigSchema.safeParse(stashEntry?.config ?? {});
  let stashRoot: string;
  try {
    stashRoot = resolveToolResultStashRoot(
      parsed.success ? parsed.data : toolResultStashConfigSchema.parse({}),
      input.env,
    );
  } catch {
    stashRoot = resolveToolResultStashRoot(toolResultStashConfigSchema.parse({}), input.env);
  }
  const made = (dirs: readonly string[]): string[] =>
    dirs.filter((dir) => {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return true;
      } catch {
        return false;
      }
    });
  return [
    ...new Set([
      ...made([resolveThreadRootsBase(input.env)]),
      ...made([
        ...(input.sessionLog === undefined ? [] : [input.sessionLog]),
        stashRoot,
        join(input.home, HARNESS_ATTACHMENTS_DIR_NAME),
        join(input.home, HARNESS_CACHE_DIR_NAME),
      ]),
    ]),
  ];
}

/** `--workspace` 解析成的絕對路徑是現成的目錄才給（不替它建）；沒給或不是目錄回 `undefined`。 */
export function sharedWriteRoot(workspace: string | undefined): string | undefined {
  return workspace !== undefined &&
    statSync(workspace, { throwIfNoEntry: false })?.isDirectory() === true
    ? workspace
    : undefined;
}

function workspaceOf(argv: readonly string[], cwd: string): string | undefined {
  const { workspace } = parseArgs({
    args: [...argv],
    options: { workspace: { type: 'string' } },
    strict: false,
    allowPositionals: true,
  }).values;
  return typeof workspace === 'string' ? resolve(cwd, workspace) : undefined;
}

/** 跟這個模組同一個副檔名的入口檔（開發時是 `.ts`，裝好之後是 `.js`）。 */
function sibling(name: string): string {
  const self = fileURLToPath(import.meta.url);
  return join(dirname(self), `${name}${extname(self)}`);
}

export interface LaunchContext {
  readonly argv: readonly string[];
  /** 旗標寫的模式；省略就讀設定列。 */
  readonly flag: ProcessModel | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  /** 專案那層 `.env` 所在的目前資料夾；省略是 `process.cwd()`。測試才傳。 */
  readonly cwd?: string;
  /** 解會話日誌的根：組合行程寫日誌用，也是對話行程的寫根之一。 */
  readonly sessionLogRoot?: () => string | undefined;
  readonly agentLoop?: AgentLoopKind;
  /** macOS 改走 {@link LaunchMode} 的 `composition` 時講一行：開發用、不能部署、部署用 Docker 映像。 */
  readonly warn?: (line: string) => void;
}

/**
 * serve 這次怎麼起：`per-thread`、macOS 原生的開發用路徑 `composition`（單一組合行程加宿主、不起監督行程），
 * 或 `print`（只印東西的旗標）。
 */
export type LaunchMode = 'per-thread' | 'composition' | 'print';

export const DEV_ONLY_NOTICE =
  'macOS 原生 serve 只給開發與試用，不能拿來部署：走單一組合行程加宿主（不經 Cordis、不起監督行程），所有對話共用一個行程，沒有每條對話的行程隔離。正式部署用 Docker 映像（docs/operations/docker.md）';

function unsupportedPlatform(platform: NodeJS.Platform): Error {
  return new Error(
    `serve 不支援在 ${platform} 原生跑：出貨的 per-thread 只在 Linux 起得來（監督行程要 signalfd、/proc 與 PR_SET_PDEATHSIG），原生的開發路徑只有 macOS。請用 Docker 映像跑（docs/operations/docker.md）`,
  );
}

const SINGLE_REMOVED = 'serve 已經沒有 single 行程模型';

/**
 * 那一列要改的地方。不帶 `--patch` 疊一次：那樣就壞的是變更紀錄，否則是 `--patch` 給的檔。
 */
function processModelRowSource(context: LaunchContext, problem: string): string {
  const patches = patchesOf(context.argv);
  const journal =
    '插件變更紀錄 $NEXUS_AGENT_HOME/plugin-journal.jsonl（用 nexus-plugin 改 process-model 那一列）';
  if (patches === undefined) return journal;
  try {
    const entries = composeDefaultEntries({ serve: true, env: context.env, warn: () => {} });
    // 只有不帶 `--patch` 時壞得一模一樣，才是紀錄寫的。
    if (rowProblem(entries) === problem) return journal;
  } catch {
    return journal;
  }
  return `--patch 給的檔（${patches.join('、')}）`;
}

/** 疊完的清單上那一列為什麼起不了 `serve`；沒問題回 `undefined`。 */
export function rowProblem(entries: readonly ConfigEntry[]): string | undefined {
  const row = entries.find((entry) => entry.name === PROCESS_MODEL_ENTRY_NAME);
  if (row === undefined) return `清單上沒有 ${PROCESS_MODEL_ENTRY_NAME} 那一列`;
  if (row.disabled === true) return `${PROCESS_MODEL_ENTRY_NAME} 那一列被停用`;
  let mode: ProcessModel;
  try {
    mode = processModelSetting(entries).mode;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return mode === 'single' ? `${PROCESS_MODEL_ENTRY_NAME} 那一列寫著 mode: single` : undefined;
}

/**
 * 這次要用哪個模型。
 *
 * 沒給旗標時看平台：Linux 照設定列；macOS 上設定列是 `per-thread` 加 `composition` 就回 `composition`，
 * 經 {@link LaunchContext.warn} 印 {@link DEV_ONLY_NOTICE}；其餘平台拋錯，指向 Docker 映像。
 *
 * @throws 旗標明講 `single`；旗標明講 `per-thread` 但不是 Linux；沒給旗標而平台不是 Linux 也不是 macOS；疊層失敗；
 *   `process-model` 那一列不在、被停用、寫壞或寫著 `single`（不論旗標）；macOS 沒給旗標而 `composition` 關著；
 *   模式是 `per-thread` 而 `thread-capacity` 那一列寫壞了（{@link supervisorThreadCapacity}）。
 */
export function resolveProcessModel(context: LaunchContext): {
  readonly mode: LaunchMode;
  readonly supervisorBinary?: string;
  readonly idleMs?: number;
  readonly capacity?: number;
  readonly warm?: number;
  readonly readOnlyIdleMs?: number;
  readonly startTimeoutMs?: number;
  readonly composition?: true;
  readonly modelRequests?: { readonly limit: number; readonly waitMs: number };
} {
  if (isPrintOnly(context.argv)) return { mode: 'print' };
  if (context.flag === 'single') {
    throw new Error(`${SINGLE_REMOVED}（命令列的 --process-model single）：拿掉這個旗標`);
  }
  if (context.flag === undefined && context.platform !== 'linux' && context.platform !== 'darwin') {
    throw unsupportedPlatform(context.platform);
  }
  if (context.flag === 'per-thread' && context.platform !== 'linux') {
    throw new Error(
      `--process-model per-thread 只在 Linux 起得來（監督行程要 signalfd、/proc 與 PR_SET_PDEATHSIG），這台是 ${context.platform}；請用 Docker 映像跑（docs/operations/docker.md）`,
    );
  }
  const entries = launchEntries(context);
  const problem = rowProblem(entries);
  if (problem !== undefined) {
    throw new Error(
      `serve 起不來，也不退回別的模式：${problem}。改 ${processModelRowSource(context, problem)}：改掉上面指的那一欄，或拿掉那一層的覆寫（沒有 single 行程模型，mode 只收 per-thread）`,
    );
  }
  const setting = processModelSetting(entries);
  if (context.flag === undefined && context.platform === 'darwin') {
    if (!setting.composition) {
      throw new Error(
        `設定列 ${PROCESS_MODEL_ENTRY_NAME} 的 composition 關著：macOS 原生只走單一組合行程加宿主，把 composition 打開`,
      );
    }
    context.warn?.(DEV_ONLY_NOTICE);
    return {
      mode: 'composition',
      ...(setting.supervisorBinary !== undefined && { supervisorBinary: setting.supervisorBinary }),
    };
  }
  const capacity = supervisorThreadCapacity(entries);
  const modelRequests = modelRequestLimit(entries);
  return {
    mode: 'per-thread',
    ...(setting.supervisorBinary !== undefined && { supervisorBinary: setting.supervisorBinary }),
    ...capacity,
    ...(setting.startTimeoutMs !== undefined && { startTimeoutMs: setting.startTimeoutMs }),
    ...(compositionModeOn('per-thread', setting) && { composition: true as const }),
    ...(modelRequests !== undefined && { modelRequests }),
  };
}

function patchesOf(argv: readonly string[]): readonly string[] | undefined {
  const { patch } = parseArgs({
    args: [...argv],
    options: { patch: { type: 'string', multiple: true } },
    strict: false,
    allowPositionals: true,
  }).values;
  return Array.isArray(patch)
    ? patch.filter((value): value is string => typeof value === 'string')
    : undefined;
}

function launchEntries(context: LaunchContext): readonly ConfigEntry[] {
  const patches = patchesOf(context.argv);
  return composeDefaultEntries({
    serve: true,
    env: context.env,
    warn: () => {},
    ...(patches !== undefined && { patches }),
  });
}

function compositionMcpServers(context: LaunchContext): Readonly<Record<string, HostMcpServer>> {
  return hostMcpServers(launchEntries(context), context.cwd ?? process.cwd());
}

/**
 * 解宿主代理用的啟動環境，跟 `serve-run.ts` 為模型請求裝代理時看的是同一份：帶 `--live` 才讀兩層 `.env`（目前資料夾、home），沒帶只有行程環境。
 *
 * - **不動行程環境**：`target` 傳複本。`loadLaunchEnv` 會把 `.env` 的值寫進 `target`，寫進真的 `context.env` 就會經 `execve`
 *   帶給監督行程與它起的每個子行程。
 * - **不印警告**：`.env` 讀不了的訊息由前台載入同一份 `.env` 時印一次；啟動器再印就是兩次。
 * - **壞的 `.env` 在這裡就丟**（任何一層設了只有啟動環境能設的名字）：換成監督行程之後前台會丟同一個錯、起不來、被一直重起，
 *   在啟動器丟，錯誤直接出現在啟動的終端機上。
 */
function proxyLaunchEnv(
  context: LaunchContext,
  home: string,
): { readonly launchEnv: LaunchEnvironment; readonly env: NodeJS.ProcessEnv } {
  const live = flagGroups(context.argv).some((group) => group.name === 'live');
  if (!live) return { launchEnv: processLaunchEnv(context.env), env: context.env };
  const env = { ...context.env };
  const launchEnv = loadLaunchEnv({
    cwd: context.cwd ?? process.cwd(),
    home,
    target: env,
    warn: () => {},
  });
  if (context.env['TMPDIR'] === undefined) Reflect.deleteProperty(env, 'TMPDIR');
  return { launchEnv, env };
}

/** macOS 原生的開發路徑：呼叫端起單一組合行程加宿主（`serve-composition.ts`）。 */
export interface CompositionLaunch {
  readonly mode: 'composition';
  /** 設定列寫的監督行程位置；組合行程與宿主照 CLI `--composition` 的找法，環境變數沒設時找它旁邊。 */
  readonly supervisorBinary?: string;
}

function compositionHostMcp(
  context: LaunchContext,
  home: string,
  proxied: ReturnType<typeof proxyLaunchEnv>,
): HostMcpNames {
  return {
    servers: compositionMcpServers(context),
    credentials: join(home, CREDENTIALS_FILE),
    stdioHost: mcpStdioHost(proxied.env, proxied.launchEnv),
  };
}

/**
 * macOS 開發路徑的宿主清單（`serve-composition.ts` 交給 `startCliPair`）：跟 `per-thread` 加組合模式寫進 home 的那一份同一個寫法，
 * 只是不寫檔（宿主的清單由 `startCliPair` 寫在它自己的暫存目錄）。
 *
 * @throws 帶 `--live` 時 `.env` 設了只有啟動環境能設的名字。
 */
export function compositionHostPlugins(context: LaunchContext): readonly HostPluginRow[] {
  const home = resolveHarnessHome(context.env);
  const proxied = proxyLaunchEnv(context, home);
  return hostPluginRows(
    context.env,
    context.cwd,
    proxied.launchEnv,
    compositionHostMcp(context, home, proxied),
  );
}

/**
 * `per-thread` 就換成監督行程，不會回來；只印東西的旗標回 `false`，呼叫端交給 `runServe`；`composition` 回 {@link CompositionLaunch}。
 *
 * @throws {@link resolveProcessModel} 會拋的、找不到監督行程或它旁邊的宿主、PDEATHSIG 會被清掉、帶 `--live` 時 `.env` 設了只有啟動環境能設的名字、
 *   清單寫不進去，或 `execve` 失敗。
 */
export function launchProcessModel(context: LaunchContext): false | CompositionLaunch {
  const model = resolveProcessModel(context);
  if (model.mode === 'print') return false;
  if (model.mode === 'composition') {
    return {
      mode: 'composition',
      ...(model.supervisorBinary !== undefined && { supervisorBinary: model.supervisorBinary }),
    };
  }
  const supervisor = model.supervisorBinary ?? findSupervisorBinary();
  if (supervisor === undefined) {
    throw new Error(
      `找不到監督行程（往上找 ${SUPERVISOR_PATH}）：在 #settings/process-model 寫 supervisorBinary（原始碼目錄用 pnpm --filter @nexus/harness run serve，會先編好）`,
    );
  }
  const host = join(dirname(supervisor), HOST_BINARY_NAME);
  if (!existsSync(host)) {
    throw new Error(
      `找不到宿主（監督行程旁邊的 ${HOST_BINARY_NAME}，${host}）：兩支要放在同一個目錄`,
    );
  }
  const composition =
    model.composition === true ? join(dirname(supervisor), COMPOSITION_BINARY_NAME) : undefined;
  if (composition !== undefined && !existsSync(composition)) {
    throw new Error(
      `找不到組合行程（監督行程旁邊的 ${COMPOSITION_BINARY_NAME}，${composition}）：process-model 的 composition 開著，三支要放在同一個目錄`,
    );
  }
  const hazards = pdeathsigHazards([
    { label: 'node', path: process.execPath },
    { label: '監督行程', path: supervisor },
    { label: '宿主', path: host },
    ...(composition === undefined ? [] : [{ label: '組合行程', path: composition }]),
  ]);
  if (hazards.length > 0) {
    throw new Error(
      `per-thread 起不來：監督行程替子行程設的 PR_SET_PDEATHSIG 會在 exec 時被核心清掉，監督行程被 SIGKILL 時會留下孤兒。${hazards.join('；')}`,
    );
  }
  const home = resolveHarnessHome(context.env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const proxied = proxyLaunchEnv(context, home);
  // 宿主的插件清單每次啟動照當下的環境重寫（整份歸 harness，`host-plugins-file.ts`）。
  writeHostPluginsFile(
    join(home, HOST_PLUGINS_FILE),
    hostPluginRows(
      context.env,
      context.cwd ?? process.cwd(),
      proxied.launchEnv,
      composition === undefined ? undefined : compositionHostMcp(context, home, proxied),
    ),
  );
  const kernelTree = { file: join(home, KERNEL_TREE_FILE) };
  if (composition !== undefined) writeKernelTreeFile(kernelTree.file);
  const resolvedSessionLog = context.sessionLogRoot?.();
  const sessionLogRoot = composition === undefined ? undefined : resolvedSessionLog;
  const conversationWrite = conversationWriteRoots({
    home,
    env: context.env,
    entries: launchEntries(context),
    sessionLog: resolvedSessionLog,
  });
  const sharedWrite = sharedWriteRoot(workspaceOf(context.argv, context.cwd ?? process.cwd()));
  const entries = launchEntries(context);
  const launch = supervisorLaunch({
    supervisor,
    host,
    home,
    execPath: process.execPath,
    execArgv: process.execArgv,
    frontEntry: sibling(PER_THREAD_ENTRIES.front),
    conversationEntry: sibling(PER_THREAD_ENTRIES.conversation),
    serveArgv: context.argv,
    ...(model.idleMs !== undefined && { idleMs: model.idleMs }),
    ...(model.capacity !== undefined && { capacity: model.capacity }),
    ...(model.warm !== undefined && { warm: model.warm }),
    ...(model.readOnlyIdleMs !== undefined && { readOnlyIdleMs: model.readOnlyIdleMs }),
    ...(model.startTimeoutMs !== undefined && { startTimeoutMs: model.startTimeoutMs }),
    ...(model.modelRequests !== undefined && { modelRequests: model.modelRequests }),
    ...(composition !== undefined && { composition }),
    ...(composition !== undefined && { kernelTree }),
    ...(sessionLogRoot !== undefined && { sessionLogRoot }),
    ...(context.agentLoop === 'native' && { approvalLedger: true }),
    ...(sessionLogRoot !== undefined &&
      persistenceRowMounted(entries) && {
        mcpApprovalFile: writeMcpApprovalFile(home, hostMcpApprovals(entries)),
      }),
    conversationWrite,
    ...(sharedWrite !== undefined && { sharedWrite }),
  });
  process.execve!(launch.file, [launch.file, ...launch.args], context.env);
  throw new Error('process.execve 回來了');
}
