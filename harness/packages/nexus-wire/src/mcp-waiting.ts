/**
 * 「哪幾台 MCP 服務還沒連上」上線的形狀（[#4641](https://github.com/DemianLi/nexus-agent/issues/4641)）。
 *
 * 載體是 `projection` frame（`projection.ts`），key 是 {@link MCP_WAITING_PROJECTION}。單元由宿主註冊
 * （`harness/apps/harness/src/mcp-waiting-host.ts`），只在會中途重試連線的組裝有；折的是日誌裡的 MCP 狀態訊息記號，
 * 所以只在提問時變。版本號另寫一份，理由同 `session-totals.ts`，由 `mcp-waiting-host.test.ts` 釘住相等。
 *
 * @module
 */

import type { WireProjection } from './projection.js';

/** 投影的 key。 */
export const MCP_WAITING_PROJECTION = 'mcp-waiting';
/** 投影的 `stateVersion`：折疊語意或 view 形狀一變就升。 */
export const MCP_WAITING_VERSION = 1;

/**
 * 讀還沒連上的服務名。
 *
 * @param projections - `ConversationState.projections`。
 * @returns 沒有、拋過、版本不認得、形狀不對，一律是空的。
 */
export function mcpWaitingOf(
  projections: Readonly<Record<string, WireProjection>>,
): readonly string[] {
  const projection = projections[MCP_WAITING_PROJECTION];
  if (
    projection === undefined ||
    projection.failed === true ||
    projection.version !== MCP_WAITING_VERSION
  ) {
    return [];
  }
  const { view } = projection;
  if (typeof view !== 'object' || view === null) return [];
  const { servers } = view as Record<string, unknown>;
  if (!Array.isArray(servers) || !servers.every((name) => typeof name === 'string')) return [];
  return servers as string[];
}
