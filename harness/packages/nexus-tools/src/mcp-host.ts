/**
 * MCP 那一列與宿主之間的名字：宿主交給 `ToolThread.services` 的服務名、那一列的插件名，與連線池的一個參數。
 * `@nexus/plugin-mcp` 與宿主都從這裡取；各服務收什麼、回什麼的型別在 `@nexus/plugin-mcp`。
 *
 * @module
 */

/** 樹上那一列的插件名：橋接列的 `origin.name` 取它，embed 的審批靠它認出 mcp 的工具。 */
export const MCP_PLUGIN_NAME = 'mcp';

export const MCP_POOL_SERVICE = 'mcp.pool@1';

/** 不是建立那一份的取用，最多等第一次連線多久（毫秒），見 `@nexus/mcp-pool` 的 `pool.ts` 檔頭的偏離。 */
export const FIRST_CONNECT_WAIT_MS = 5_000;

export const MCP_CREDENTIALS_SERVICE = 'mcp.credentials@1';

/**
 * 宿主給的 host 服務：把一列設定換成 Rust 宿主 `mcp/client` 的 `open` 收的 `server`（HTTP 的 headers 代入、`credentialHeaders`；
 * stdio 的 command 絕對路徑、整份 env、`credentialEnv`），不能換就拋。有它、又有 {@link MCP_HOST_BRIDGE_SERVICE}，這條 thread 的 MCP 連線走宿主，
 * 不自己連、也不用 {@link MCP_POOL_SERVICE}。
 */
export const MCP_HOST_ROW_SERVICE = 'mcp.host-row@1';

/** 宿主門面在插件服務表上的名字，同 `@nexus/host-bridge` 的 `HOST_BRIDGE_SERVICE`（harness 有一支測試釘住兩邊相等；外掛不相依那個套件）。 */
export const MCP_HOST_BRIDGE_SERVICE = 'hostBridge';

/** 宿主給的 host 服務：把宣告了 `sandbox` 的 stdio 設定換成包過的 command 與 args。不能套就拋。 */
export const MCP_SANDBOX_SERVICE = 'mcp.sandbox-wrapper@1';

/** 宿主給的 host 服務：沒宣告 `sandbox` 的 stdio 也包一層，宿主行程被硬殺時子行程跟著走。包不了回 `undefined`，照舊直接起。 */
export const MCP_GUARD_SERVICE = 'mcp.guard-wrapper@1';

/**
 * mcp 那一列從宿主取介面的 handle（manifest 的 `consumes`，`provider: host`）：值是逐條 thread 的，所以 handle 本身只是問法，
 * 取用時才帶這條 thread。宿主這條 thread 沒有提供那個介面是 `undefined`（缺席，行為同介面不存在）。
 *
 * 取用要先宣告：沒宣告 `provider: host` 的列沒有這個 handle；組合模式下取用還要過內核的授權（沒宣告回 `Denied` 並進稽核）。
 */
export interface HostInterfaceHandle<T> {
  forThread(thread: object): Promise<T | undefined>;
}
