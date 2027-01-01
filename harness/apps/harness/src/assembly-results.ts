/**
 * 對話行程組裝一條 thread 之後，攔工具的列掛上了還是掉了：對話行程經 `front-plugin-failures.ts` 那條線交給前台，
 * 前台自己不組裝對話，對照快照靠它才知道（`thread-plugin-list.ts` 的 `noteResults`）。
 *
 * @module
 */

import { createHash } from 'node:crypto';

import { withMcpUrlsHeldByHost } from './composition-mcp-bridge.js';
import type { LoadedPluginConfig, StartupDrop } from './plugin-config.js';
import { rowKey } from './plugin-row-state.js';

/** 一列的結果。時間都是 {@link resultClock} 的值。 */
export type RowResult = {
  readonly id: string;
  /** {@link declarationDigest} */
  readonly digest: string;
} & (
  | {
      readonly kind: 'mounted';
      /** 它在這個行程的樹上從什麼時候起掛著，不確定時取早的。預熱的行程在綁對話之前就掛好了。 */
      readonly tree: number;
      /** 這一次組裝什麼時候開始的。 */
      readonly thread: number;
    }
  | {
      readonly kind: 'dropped';
      /** 掉在樹上（`apply`、`requires`），還是組這條 thread 的時候。 */
      readonly step: 'tree' | 'thread';
      readonly stage: StartupDrop['stage'];
      /** 這一次失敗什麼時候結束的。 */
      readonly at: number;
    }
);

export interface AssemblyResults {
  /** 那條 thread 讀到的清單的 `LoadedPluginConfig.acceptedSeq`。 */
  readonly acceptedSeq: number | null;
  /** 只有知道結果的列。組裝失敗時沒掉的那幾列不知道，不在裡面。 */
  readonly rows: readonly RowResult[];
}

/** 開機起算的微秒。Linux 上同一台機器的每個行程讀到的是同一個鐘，不受改系統時間影響。 */
export const resultClock = (): number => Number(process.hrtime.bigint() / 1000n);

/** 一列宣告的摘要。MCP 的網址先換成占位的：組合模式的對話行程手上沒有真的網址，不換就永遠對不上前台的。 */
export function declarationDigest(
  loaded: Pick<LoadedPluginConfig, 'entries' | 'ids'>,
  id: string,
): string {
  const entry = loaded.entries[loaded.ids.indexOf(id)];
  const held = entry === undefined ? [] : withMcpUrlsHeldByHost([entry]);
  return createHash('sha256')
    .update(rowKey({ entries: held, ids: [id] }, id))
    .digest('hex');
}
