/**
 * **登記不跟著根的 fiber 走，這是承重的。** `ctx.logger.exporter()` 是一個 `ctx.effect`，根卸載時它會和樹上其他 fiber 的 disposer 同時被收掉；
 * 而 Cordis 在 fiber 的 `_unload` 裡把 disposer 拋的錯記成 `ctx.logger.error`——那一刻 exporter 常常已經被收了，錯誤只進緩衝。
 * 登記的 fiber 是 keeper 的，根卸載收不到它；keeper 不卸載，活到行程結束。
 *
 * @module
 */

import { Context as CordisContext } from '@nexus/cordis';
import type { Context } from '@nexus/cordis';

import { LOG_LEVEL_NUMBERS } from './server-log.js';
import type { ServerLog } from './server-log.js';

const ALL_LEVELS = LOG_LEVEL_NUMBERS.debug;

/**
 * 先把樹的 logger 緩衝裡已有的話倒進來，再登記即時的。
 *
 * @param ctx - Cordis 的根 context（`PluginTree.context()`）。
 */
export function bridgeTreeLog(ctx: Context, serverLog: ServerLog): void {
  for (const message of ctx.logger.buffer.slice()) serverLog.ingest(message);
  const keeper = new CordisContext();
  keeper.logger = ctx.logger;
  keeper.logger.exporter({
    levels: { default: ALL_LEVELS },
    export: (message) => {
      serverLog.ingest(message);
    },
  });
}
