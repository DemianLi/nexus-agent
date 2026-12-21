/**
 * per-thread 的前台開始聽之後，經宿主把清單上的 MCP 列各 `open` 一次，連不上的印進伺服器日誌，再收掉。
 *
 * - 組合模式關著（{@link startMcpHostReport}）：前台用自己在宿主上的連線 `open`。
 * - 組合模式開著（{@link startCompositionMcpReport}）：宿主的 `mcp/client` 只收組合行程開連線（`open`），前台改經監督行程請一個組合行程代開，只送名字
 *   （{@link compositionProbeBridge}）。只報一次由前台保證：前台只組這一次，監督行程不對每個組合行程廣播。
 *
 * **跟 single 的差別**：single 在開始聽之前報，這裡在之後；宿主的取用最多等 5 秒，慢起的 server 報的是 `still connecting`。
 * 見 `docs/operations.md`〈行程模型：`single` 與 `per-thread`〉。
 *
 * @module
 */

import { ABSENT_HOST_BRIDGE, createHostBridge, HostCallError } from '@nexus/host-bridge';
import type { HostBridge } from '@nexus/host-bridge';
import type { PluginEntry, PluginWarning } from '@nexus/core';

import { connectHost } from './host-client.js';
import type { AssemblyDrop } from './agent-factory.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { ROW_RULES } from './plugin-row-rules.js';
import { defaultModelPlugin } from './settings/default-model.js';
import { startupSetting } from './settings/startup.js';
import { assemblyDropsOf, startupWarning } from './startup-audit.js';
import type { McpProbeOutcome } from './supervisor-protocol.js';

/** 宿主在監督行程的 `--run-dir` 底下聽的 socket 檔名；對話行程經 `--host-socket` 拿到的也是它，前台沒有這個旗標，自己照同一個位置接。 */
export const HOST_SOCKET_FILE = 'host.sock';

export const MCP_PLUGIN_MODULE = '@nexus/plugin-mcp';

export interface McpProbeResult {
  readonly warnings: readonly PluginWarning[];
  readonly dropped: readonly AssemblyDrop[];
}

/**
 * 只留 MCP 列的那一段警告（可能是空的），排版同 single 的 `startupWarning`。讀清單那一次掉的、寫了沒作用的 `config`
 * 與其他列的警告，起動前已經印過，不重印。
 */
export function mcpReportLines(
  loaded: Pick<LoadedPluginConfig, 'rows'>,
  probe: McpProbeResult,
): readonly string[] {
  const mcpIds = new Set(
    [...loaded.rows.values()]
      .filter((row) => row.module === MCP_PLUGIN_MODULE)
      .map((row) => row.id),
  );
  return startupWarning(
    { rows: loaded.rows, dropped: [], ignoredConfig: [] },
    assemblyDropsOf(loaded, probe.dropped).filter((drop) => mcpIds.has(drop.id)),
    probe.warnings.filter((warning) => mcpIds.has(warning.origin.id)),
  );
}

const SHIPPED_ROW_IDS: ReadonlySet<string> = new Set(ROW_RULES.map((rule) => rule.id));

/** 報告那一次組裝的清單：前台的 `apply` 只該有起動試組那一次，試組掉的列同一個行程裡不再試（`docs/operations.md`〈行程模型〉）。 */
export function mcpProbePlugins(
  loaded: Pick<LoadedPluginConfig, 'rows'>,
  plugins: readonly PluginEntry[],
  trialDropped: ReadonlySet<PluginEntry>,
): readonly PluginEntry[] {
  const { provider } = startupSetting(plugins, defaultModelPlugin);
  return plugins.map((entry) => {
    if (trialDropped.has(entry)) return { ...entry, disabled: true };
    const row = loaded.rows.get(entry);
    if (row?.module === MCP_PLUGIN_MODULE || entry.id === provider) return entry;
    return SHIPPED_ROW_IDS.has(row?.id ?? '') ? entry : { ...entry, disabled: true };
  });
}

export interface McpHostReportOptions {
  /** 監督行程的 `hello` 帶來的 token；沒收到就不報，記一行。 */
  readonly token: string | undefined;
  readonly hostSocket: string;
  /** 用這個門面組一次、收掉，回要印的行。 */
  readonly probe: (bridge: HostBridge) => Promise<readonly string[]>;
  readonly warn: (line: string) => void;
  /** 測試換掉連線；預設 {@link connectHost}。 */
  readonly connect?: (
    bridge: ReturnType<typeof createHostBridge>,
    token: string,
  ) => { close(): void } | undefined;
}

export interface McpHostReport {
  /** 印完（或沒得印）時落定；不 reject。 */
  readonly done: Promise<void>;
  /** 收尾：關宿主連線，等還在跑的那一次落定；之後不再印。 */
  close(): Promise<void>;
}

export function startMcpHostReport(options: McpHostReportOptions): McpHostReport {
  const { token, warn } = options;
  if (token === undefined) {
    warn('[MCP] 沒拿到連宿主的 token，起動時不報連不上的 MCP server');
    return { done: Promise.resolve(), close: () => Promise.resolve() };
  }
  const handle = createHostBridge();
  const connect =
    options.connect ??
    ((bridge, hostToken) =>
      connectHost({ hostSocket: options.hostSocket, token: hostToken, log: () => {}, bridge }));
  const client = connect(handle, token);
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  let release: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
    unsubscribe = handle.bridge.onReady(() => {
      resolve();
    });
  });
  const done = (async () => {
    await ready;
    unsubscribe?.();
    if (closed) return;
    try {
      const lines = await options.probe(handle.bridge);
      if (closed) return;
      for (const line of lines) warn(line);
    } catch (error) {
      if (!closed) {
        warn(
          `[MCP] 起動後經宿主試連 MCP server 失敗：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      client?.close();
    }
  })();
  return {
    done,
    close: async () => {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      release?.();
      client?.close();
      await done;
    },
  };
}

/** 組合行程代開一次的結果；`signal` 中止時以它的 reason 拒絕。 */
export type McpProbeAsk = (name: string, signal: AbortSignal) => Promise<McpProbeOutcome>;

/**
 * 組合模式下前台試組用的宿主門面：`mcp/client` 的 `open` 只取 `server.serverName`，經 `ask` 請組合行程代開。
 *
 * - `ready`／`warning`：照宿主的清單文件形狀交一份空清單（`warning` 原樣帶），再交 `ready`；跟宿主一樣不收尾，掛到呼叫端取消。
 * - `failed`：以宿主的錯誤碼與那句話丟 `HostCallError`，跟前台直接叫宿主時拿到的一樣。
 * - 其他服務與 method 當宿主不在。
 */
export function compositionProbeBridge(ask: McpProbeAsk): HostBridge {
  return {
    async call(service, method, payload, options) {
      if (service !== 'mcp/client' || method !== 'open') {
        return ABSENT_HOST_BRIDGE.call(service, method, payload, options);
      }
      const server = (payload as { server?: { serverName?: unknown } } | null)?.server;
      if (typeof server?.serverName !== 'string') {
        throw new HostCallError('bad_payload', 'open 要帶 server.serverName');
      }
      const signal = options?.signal ?? new AbortController().signal;
      const outcome = await ask(server.serverName, signal);
      if (outcome.kind === 'failed') {
        throw new HostCallError(outcome.code as HostCallError['code'], outcome.message);
      }
      const document = JSON.stringify({
        tools: [],
        instructions: '',
        warning: outcome.kind === 'warning' ? outcome.message : null,
      });
      options?.onId?.(0);
      options?.onChunk?.(document);
      options?.onChunk?.({ ready: { chunks: 1, bytes: Buffer.byteLength(document, 'utf8') } });
      return new Promise((_resolve, reject) => {
        const settle = (): void => {
          reject(new HostCallError('cancelled', '呼叫端取消了'));
        };
        if (signal.aborted) settle();
        else signal.addEventListener('abort', settle, { once: true });
      });
    },
    onReady: ABSENT_HOST_BRIDGE.onReady,
    onEvent: ABSENT_HOST_BRIDGE.onEvent,
  };
}

export interface CompositionMcpReportOptions {
  /** 經監督行程請一個組合行程代開（`SupervisorClient.mcpProbe`）。 */
  readonly ask: McpProbeAsk;
  /** 用這個門面組一次、收掉，回要印的行。 */
  readonly probe: (bridge: HostBridge) => Promise<readonly string[]>;
  readonly warn: (line: string) => void;
}

/**
 * 組合模式的起動報告：開始聽之後非同步組一次。監督行程還沒有組合行程可交時會一直等（預熱池是 0、還沒有人開對話），不擋起動；
 * `close` 收掉還在等的那幾次，之後不再印。
 */
export function startCompositionMcpReport(options: CompositionMcpReportOptions): McpHostReport {
  const stop = new AbortController();
  let closed = false;
  const bridge = compositionProbeBridge((name, signal) =>
    options.ask(name, AbortSignal.any([signal, stop.signal])),
  );
  const done = (async () => {
    try {
      const lines = await options.probe(bridge);
      if (closed) return;
      for (const line of lines) options.warn(line);
    } catch (error) {
      if (!closed) {
        options.warn(
          `[MCP] 起動後經組合行程試連 MCP server 失敗：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  })();
  return {
    done,
    close: async () => {
      if (closed) return;
      closed = true;
      stop.abort(new Error('serve 收了，不再等組合行程試連'));
      await done;
    },
  };
}
