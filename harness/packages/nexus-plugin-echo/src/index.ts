/**
 * `@nexus/plugin-echo`——第一顆搬上 Cordis 樹的插件（[#1416](https://github.com/DemianLi/nexus-agent/issues/1416) PR 2）。
 *
 * 它的功能刻意薄到沒有意義：一個把輸入原樣回聲的工具。**它的價值不在功能，在相依關係**
 * （[#30](https://github.com/DemianLi/nexus-agent/issues/30)）：這個套件只相依 `@nexus/sdk`（規範）、`@nexus/tools`
 * （服務定義）與 `zod`，**沒有一行 import `@nexus/core`、`@nexus/harness` 或 LangChain**
 * ——外部插件只該看見 SDK 與服務定義（https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/decisions-2026-10-11.md §3-4 第 17 條）。工具是 `NexusTool`（契約 `2.0.0`，#2351），參數用 zod 寫、
 * 交出去的是 `z.toJSONSchema()` 以 input 模式編出來的 JSON Schema。
 *
 * ## 形狀
 *
 * 新契約（`@nexus/sdk/v2`，設計 `docs/design/plugin-contract-and-kernel.md` K1、K2）：具名匯出 `manifest`（`contract: 'v2'`）、
 * `apply(handles, config, signal)` 與把兩者包起來的 `plugin`；**不再有 `name`／`inject`／`Config`，也沒有 `Context`**。
 *
 * - 要的 handle 在 manifest 的 `consumes` 宣告（`tools`，`^2.0.0`），`apply` 只拿得到宣告過的那些加 `log`。
 * - 登記工具的 disposer 由 handle 的另一頭（單進程的轉接層、組合進程的葉子薄層）保管：這一列卸載時先 abort `signal`、再逆序收回。
 * - 工具本體是純函式 {@link createEchoTool}，只閉包 `prefix`、不碰 handle：樹上這一列卸了之後，開著的對話手上的舊工具
 *   物件照樣能跑（決議 §3-2 第 6 條，插件更新只給新對話）。
 *
 * 舊的 `NexusPlugin` 外殼（`createEchoPlugin`、`echoPlugin`）不在這裡：它是測試夾具，住在 `harness/apps/harness` 的
 * `echo.fixture.ts`，包同一個 {@link createEchoTool}，讓工具定義只有一個出處。
 *
 * @module
 */

import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import { zodTool } from '@nexus/tools';
import type { NexusTool } from '@nexus/tools';
import { z } from 'zod';

/** 註冊出來的工具名。組裝點要把它排進 `toolOrder` 時用得到。 */
export const ECHO_TOOL_NAME = 'echo';

/** 前綴的預設值。 */
export const DEFAULT_ECHO_PREFIX = '回聲';

/**
 * 這個插件的設定。
 *
 * `strictObject` 不是隨手選的：未知欄位讓載入失敗是登記過的偏離，理由見 `@nexus/core` 的 `plugin.ts` 檔頭；
 * manifest 的 `config` 也必須是 `strictObject`。預設值寫在 schema 裡，不寫在 `apply` 裡。
 */
export const echoConfigSchema = z.strictObject({
  /**
   * 回聲前面加的前綴。同一顆插件掛載多次是合法的（列 id 不同），但兩次都註冊 `echo` 這個工具名會在登記處撞名。
   */
  prefix: z.string().default(DEFAULT_ECHO_PREFIX),
});

/** 驗過的設定。 */
export type EchoConfig = z.infer<typeof echoConfigSchema>;

/** 工廠收的東西：schema 的**輸入面**，所以每一格都可以省略。 */
export type EchoPluginOptions = z.input<typeof echoConfigSchema>;

const echoToolSchema = z.object({
  message: z.string().describe('要回聲的訊息'),
});

/**
 * 造那個回聲工具。純函式：只閉包 `prefix`。
 *
 * @param prefix - 回聲前面加的前綴。
 * @returns 工具實例。
 */
export function createEchoTool(prefix: string = DEFAULT_ECHO_PREFIX): NexusTool {
  return zodTool({
    name: ECHO_TOOL_NAME,
    description: '把收到的訊息原樣回聲，用來確認工具接線是通的。',
    schema: echoToolSchema,
    run: ({ message }) => ({ ok: true, content: `${prefix}：${message}` }),
  });
}

/**
 * echo 拿到的 `tools` handle：只用登記。登記的東西由葉子薄層（或單進程的轉接層）保管 disposer，這一列卸載時先 abort `signal`、再逆序收回，
 * 插件自己不收。
 */
export interface EchoToolsHandle {
  register(tool: NexusTool): unknown;
}

const tools = defineHandle<EchoToolsHandle>()('tools', '^2.0.0');

/** 設定的 schema 是 `manifest.config`，不另外匯出第二份名字（K1）。 */
export const manifest = defineManifestV2({
  id: 'echo',
  version: '0.1.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [],
  consumes: [tools],
  config: echoConfigSchema,
  // 換程式碼要重啟行程；設定一改，下一條 thread 看到新值，開著的不動（#1405、決議 §3-2 第 6 條）。
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

/**
 * 掛上：把回聲工具登記進 `tools` handle。
 *
 * 不寫 `log`：舊入口 `apply(ctx)` 掛上時沒有日誌行，single 模式（出貨）的啟動輸出照舊。
 *
 * @param handles - 這一列拿到的 handle（`tools` 與每列都有的 `log`）。
 * @param config - 驗過的設定。
 * @param signal - 這一列卸載時 abort。
 */
export const plugin = definePluginV2({
  manifest,
  apply(handles, config, signal) {
    if (signal.aborted) return;
    handles.tools.register(createEchoTool(config.prefix));
  },
});

export const apply = plugin.apply;
