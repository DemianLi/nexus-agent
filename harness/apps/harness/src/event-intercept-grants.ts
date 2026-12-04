/**
 * 哪幾顆插件拿得到攔截事件（waterfall 派發）的訂閱（#3554、設計 K9）。
 *
 * waterfall 監聽者帶 `next()`，可以擋下或改寫工具呼叫，所以除了 manifest 的 `subscribes` 宣告之外另外授權。名單內容是那一列的
 * 模組 specifier（`cordis.yml` 的 `name`），single 與組合模式查同一份。稽核留給 #2572。
 *
 * @module
 */

export type EventInterceptGrants = ReadonlySet<string>;

export const DEFAULT_EVENT_INTERCEPT_GRANTS: EventInterceptGrants = new Set([
  '@nexus/plugin-workspace-changes',
]);

/**
 * 事件表裡派發方式是 waterfall 的事件。事件表是型別、執行期查不到，所以在這裡列一份；`event-intercept-grants.test.ts` 對照
 * 事件宣告的 `@mode`，多一顆或少一顆都紅。
 */
export const WATERFALL_EVENTS: ReadonlySet<string> = new Set([
  'tools/pre-execute',
  'tools/execute',
  'tools/post-execute',
  'agent/pre-step',
  'agent/request-error',
  'llm/stream',
]);

/**
 * @param grants - 授權名單。
 * @param row - 訂閱的那一列，只用在訊息裡。
 * @param module - 那一列的模組 specifier；認不出來是 `undefined`，不授權。
 * @param event - 要訂的事件名。
 * @throws {Error} 事件是 waterfall 而模組不在名單上。
 */
export function assertInterceptGranted(
  grants: EventInterceptGrants,
  row: string,
  module: string | undefined,
  event: string,
): void {
  if (!WATERFALL_EVENTS.has(event)) return;
  if (module !== undefined && grants.has(module)) return;
  throw new Error(`${row} 沒有授權訂攔截事件 ${event}，events.on 回 Denied`);
}
