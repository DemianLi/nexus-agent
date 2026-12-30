/**
 * 「哪幾台 MCP 服務還沒連上」的投影，宿主註冊端。線上的形狀與讀法在 `@nexus/wire` 的 `mcp-waiting.ts`。
 *
 * 折的是日誌裡的狀態訊息記號（`@nexus/tools` 的 `serverStateMarkOf`）：`not-connected` 進清單，其他三種出清單。
 * 只在會中途重試的組裝註冊（條件同補工具那一步），別的組裝顯示「再問一次會重新嘗試」就是假話。
 * 不在 `SESSION_LEDGER_UNITS`：子代理的歷史頁也折那一組。
 *
 * @module
 */

import type { NexusPlugin, PluginEntry, ProjectionUnit, SessionEvent } from '@nexus/core';
import { serverStateMarkOf } from '@nexus/tools';
import { MCP_WAITING_PROJECTION, MCP_WAITING_VERSION } from '@nexus/wire';

/**
 * @param configured - 設定裡沒停用的每一台；送出前照它過濾，拿掉或停用的重啟後一打開就不列。
 */
export function mcpWaitingUnit(
  configured: ReadonlySet<string>,
): ProjectionUnit<readonly string[], { readonly servers: readonly string[] }> {
  return {
    key: MCP_WAITING_PROJECTION,
    stateVersion: MCP_WAITING_VERSION,
    init: () => [],
    apply: (state: readonly string[], event: SessionEvent) => {
      const mark = serverStateMarkOf(event);
      if (mark === undefined) return state;
      const listed = state.includes(mark.server);
      if (mark.state === 'not-connected') return listed ? state : [...state, mark.server];
      return listed ? state.filter((name) => name !== mark.server) : state;
    },
    view: (state) => ({ servers: state.filter((name) => configured.has(name)) }),
  };
}

/** 把單元註冊進這次組裝的投影註冊表。 */
export function createMcpWaitingPlugin(configured: ReadonlySet<string>): PluginEntry {
  const plugin: NexusPlugin = {
    name: 'mcp-waiting',
    apply(registry) {
      registry.projections.register(mcpWaitingUnit(configured) as ProjectionUnit);
    },
  };
  return { plugin };
}
