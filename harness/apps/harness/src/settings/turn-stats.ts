/**
 * 每題統計表的**設定條目**（[#3951](https://github.com/DemianLi/nexus-agent/issues/3951)）。行為見 `../turn-stats/turn-stats.ts`。
 *
 * **這一顆不裝功能，只講設定**，`apply` 是空的，同 `thread-search` 那一列：值由 `startupSetting` 在起動期讀出來。
 *
 * - `timeZone`：日期照哪個時區切，IANA 名稱或 `UTC`，預設 `Asia/Taipei`。整台同一個：統計與檢索的日期條件、`label-backfill` 只寫日期的
 *   `--from` 與 `--to` 都照它。
 *
 * **寫壞整個起不來、也關不掉**：掉了或關了之後值回到預設的時區，日期會悄悄切在別的地方，數字看起來正常卻是錯的。
 *
 * @module
 */

import { z } from 'zod';

import type { NexusPlugin, PluginRegistry } from '@nexus/core';
import { canonicalClientTimeZone } from '@nexus/wire';

/** 這一列在訊息裡叫什麼。 */
export const TURN_STATS_PLUGIN_NAME = 'turn-stats';

/** 出廠的時區。 */
export const DEFAULT_STATS_TIME_ZONE = 'Asia/Taipei';

/** `strictObject`：多寫一個欄位是打錯字。 */
export const turnStatsConfigSchema = z.strictObject({
  /** 見檔頭。 */
  timeZone: z
    .string()
    .refine((value) => canonicalClientTimeZone(value) !== undefined, {
      message: 'timeZone 要是 IANA 時區名稱（例如 Asia/Taipei）或 UTC',
    })
    .default(DEFAULT_STATS_TIME_ZONE),
});

/** 驗過的設定。 */
export type TurnStatsConfig = z.infer<typeof turnStatsConfigSchema>;

/** 只講設定的那一顆，見檔頭。 */
export const turnStatsPlugin: NexusPlugin<TurnStatsConfig> = {
  name: TURN_STATS_PLUGIN_NAME,
  Config: turnStatsConfigSchema,
  apply: (_registry: PluginRegistry, _config: TurnStatsConfig): void => {
    // 空的：組裝期沒有消費者。
  },
};

export default turnStatsPlugin;
