/**
 * MCP 那一列與宿主之間的名字：宿主交給 `ToolThread.services` 的服務名、那一列的插件名，與連線池的一個參數。
 * `@nexus/plugin-mcp` 與宿主都從這裡取；各服務收什麼、回什麼的型別在 `@nexus/plugin-mcp`。
 *
 * @module
 */

/** 樹上那一列的插件名：橋接列的 `origin.name` 取它，embed 的審批靠它認出 mcp 的工具。 */
export const MCP_PLUGIN_NAME = 'mcp';

/** 宿主交連線池的服務名。 */
export const MCP_POOL_SERVICE = 'mcp:pool';

/** 不是建立那一份的取用，最多等第一次連線多久（毫秒），見 `@nexus/plugin-mcp` 的 `pool.ts` 檔頭的偏離。 */
export const FIRST_CONNECT_WAIT_MS = 5_000;

/** 宿主交憑證服務的服務名。 */
export const MCP_CREDENTIALS_SERVICE = 'mcp:credentials';

/**
 * 宿主給的 host 服務：把一列設定換成 Rust 宿主 `mcp/client` 的 `open` 收的 `server`（HTTP 的 headers 代入、`credentialHeaders`；
 * stdio 的 command 絕對路徑、整份 env、`credentialEnv`），不能換就拋。有它、又有 {@link MCP_HOST_BRIDGE_SERVICE}，這條 thread 的 MCP 連線走宿主，
 * 不自己連、也不用 {@link MCP_POOL_SERVICE}。
 */
export const MCP_HOST_ROW_SERVICE = 'mcpHostRow';

/** 宿主門面在插件服務表上的名字，同 `@nexus/host-bridge` 的 `HOST_BRIDGE_SERVICE`（harness 有一支測試釘住兩邊相等；外掛不相依那個套件）。 */
export const MCP_HOST_BRIDGE_SERVICE = 'hostBridge';

/** 宿主給的 host 服務：把宣告了 `sandbox` 的 stdio 設定換成包過的 command 與 args。不能套就拋。 */
export const MCP_SANDBOX_SERVICE = 'mcpSandbox';

/** 宿主給的 host 服務：沒宣告 `sandbox` 的 stdio 也包一層，宿主行程被硬殺時子行程跟著走（#2197）。包不了回 `undefined`，照舊直接起。 */
export const MCP_GUARD_SERVICE = 'mcpGuard';
