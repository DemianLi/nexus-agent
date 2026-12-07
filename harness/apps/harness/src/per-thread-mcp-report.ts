/**
 * per-thread 的前台開始聽之後，經宿主把清單上的 MCP 列各 `open` 一次，連不上的印進伺服器日誌，再收掉。
 *
 * 起動前的試組用不連線的門面（`mcp-trial-host-bridge.ts`），連不上的 server 在那一次報不出來。這裡補上：前台拿監督行程給的 token
 * 連宿主，等宿主就緒（`onReady`），用真的門面把試組再組一次，交給 {@link mcpReportLines} 只挑 MCP 列的警告與掉的列，
 * 照 single 的 `startupWarning` 排版印一次。不擋起動；收尾時還沒做完的就放掉，不印。
 *
 * **跟 single 的差別**：single 在開始聽之前報，這裡在之後；宿主的取用最多等 5 秒，慢起的 server 報的是 `still connecting`。
 * 見 `docs/operations.md`〈行程模型：`single` 與 `per-thread`〉。
 *
 * @module
 */

import { createHostBridge } from '@nexus/host-bridge';
import type { HostBridge } from '@nexus/host-bridge';
import type { PluginWarning } from '@nexus/core';

import { connectHost } from './host-client.js';
import type { AssemblyDrop } from './agent-factory.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { assemblyDropsOf, startupWarning } from './startup-audit.js';

/** 宿主在監督行程的 `--run-dir` 底下聽的 socket 檔名；對話行程經 `--host-socket` 拿到的也是它，前台沒有這個旗標，自己照同一個位置接。 */
export const HOST_SOCKET_FILE = 'host.sock';

/** MCP 那一顆外掛的模組名：清單上 `name` 寫的就是它。 */
export const MCP_PLUGIN_MODULE = '@nexus/plugin-mcp';

/** 經宿主再組一次的結果裡，這裡讀的部分。 */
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

/** {@link startMcpHostReport} 的選項。 */
export interface McpHostReportOptions {
  /** 監督行程的 `hello` 帶來的 token；沒收到就不報，記一行。 */
  readonly token: string | undefined;
  /** 宿主聽的 socket。 */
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

/** {@link startMcpHostReport} 交回的把手。 */
export interface McpHostReport {
  /** 印完（或沒得印）時落定；不 reject。 */
  readonly done: Promise<void>;
  /** 收尾：關宿主連線，等還在跑的那一次落定；之後不再印。 */
  close(): Promise<void>;
}

/** 見檔頭。 */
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
