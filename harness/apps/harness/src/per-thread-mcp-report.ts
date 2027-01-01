/**
 * per-thread 的前台開始聽之後，經宿主把清單上的 MCP 列各 `open` 一次，連不上的印進伺服器日誌，再收掉。
 *
 * - 組合模式關著（{@link startMcpHostReport}）：前台用自己在宿主上的連線 `open`。
 * - 組合模式開著（{@link startCompositionMcpReport}）：宿主的 `mcp/client` 只收組合行程開連線（`open`），前台叫只收前台的 `probe`，只送名字
 *   （{@link compositionProbeBridge}、{@link hostProbeAsk}）。不需要組合行程，預熱池是 0 也當場報。只報一次由前台保證：前台只組這一次。
 *
 * **跟 single 的差別**：single 在開始聽之前報，這裡在之後；宿主的取用最多等 5 秒，慢起的 server 報的是 `still connecting`。
 * 見 `docs/internals/process-model.md`〈啟動後報告 MCP server〉。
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
  composition: boolean,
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
    composition,
  );
}

const SHIPPED_ROW_IDS: ReadonlySet<string> = new Set(ROW_RULES.map((rule) => rule.id));

/** 報告那一次組裝的清單：前台的 `apply` 只該有起動試組那一次，試組掉的列同一個行程裡不再試（`docs/internals/process-model.md`〈插件模組與試組〉）。 */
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

/**
 * 試連一台的結果。`ready`：連得上；`warning`：連不上的原因；`failed`：宿主回錯，`code` 與 `message` 原樣是宿主的。
 */
export type McpProbeOutcome =
  | { readonly kind: 'ready' }
  | { readonly kind: 'warning'; readonly message: string }
  | { readonly kind: 'failed'; readonly code: string; readonly message: string };

/** 試連一台；`signal` 中止時以它的 reason 拒絕。 */
export type McpProbeAsk = (name: string, signal: AbortSignal) => Promise<McpProbeOutcome>;

/**
 * 組合模式下前台試組用的宿主門面：`mcp/client` 的 `open` 只取 `server.serverName`，經 `ask` 試連。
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
        unlisted: true,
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

/** 宿主連線的事：這一次沒送到，或送到了不知道結果。等宿主下一次就緒再問。 */
const HOST_GONE: ReadonlySet<string> = new Set(['host_lost', 'host_unavailable']);
/** 宿主沒有這個方法，或不讓前台叫它：版本比 serve 舊的宿主。 */
const NO_PROBE: ReadonlySet<string> = new Set(['unknown_method', 'denied']);

/** 等宿主下一次就緒（現在就緒的話馬上回）；`signal` 中止時以它的 reason 拒絕。 */
function nextReady(host: HostBridge, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      unsubscribe();
      reject(signal.reason as Error);
    };
    // 已經就緒的門面在登記當下就叫 listener，那時 `unsubscribe` 還沒拿到：晚一步再收。
    const unsubscribe = host.onReady(() => {
      queueMicrotask(() => {
        signal.removeEventListener('abort', onAbort);
        unsubscribe();
        resolve();
      });
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 用前台自己的宿主連線叫 `mcp/client` 的 `probe`（只收前台、只收名字）。宿主還沒連上或連線斷了就等它下一次就緒再問，
 * 不把它報成 server 連不上；`stop` 或 `signal` 中止時停下。
 */
export function hostProbeAsk(host: HostBridge, stop: AbortSignal): McpProbeAsk {
  return async (name, signal) => {
    const aborted = AbortSignal.any([signal, stop]);
    for (;;) {
      aborted.throwIfAborted();
      try {
        const answer = (await host.call(
          'mcp/client',
          'probe',
          { name, elicitation: true },
          { signal: aborted },
        )) as { warning?: unknown } | null;
        return typeof answer?.warning === 'string'
          ? { kind: 'warning', message: answer.warning }
          : { kind: 'ready' };
      } catch (error) {
        if (!(error instanceof HostCallError)) throw error;
        if (!HOST_GONE.has(error.code)) {
          return { kind: 'failed', code: error.code, message: error.message };
        }
        await nextReady(host, aborted);
      }
    }
  };
}

export type CompositionMcpReportOptions = McpHostReportOptions;

/**
 * 組合模式的起動報告：前台連宿主、就緒後組一次，`mcp/client` 的 `open` 換成宿主的 `probe`（{@link hostProbeAsk}），
 * 不需要組合行程。`close` 收掉還在等的那幾次，之後不再印。
 */
export function startCompositionMcpReport(options: CompositionMcpReportOptions): McpHostReport {
  const stop = new AbortController();
  const report = startMcpHostReport({
    ...options,
    probe: async (host) => {
      const ask = hostProbeAsk(host, stop.signal);
      let unsupported = false;
      const lines = await options.probe(
        compositionProbeBridge(async (name, signal) => {
          const outcome = await ask(name, signal);
          if (outcome.kind === 'failed' && NO_PROBE.has(outcome.code)) unsupported = true;
          return outcome;
        }),
      );
      return unsupported
        ? ['[MCP] 宿主做不了試連（版本比 serve 舊），起動時不報連不上的 MCP server']
        : lines;
    },
  });
  return {
    done: report.done,
    close: () => {
      stop.abort(new Error('serve 收了，不再等試連'));
      return report.close();
    },
  };
}
