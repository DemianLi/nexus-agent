/**
 * 原始碼模式（tsx 直接跑 `src/`）的 worker 入口；編好的 `lib/` 不用它，也不出貨。
 *
 * Node 低於 22.22.3（含支援的下限 22.19）時，tsx 只在主執行緒裝載入器，worker 由 Node 自己剝型別載起來，`.js` 對不到 `.ts`、
 * `@nexus/*` 也解不到 `src/`。所以在 worker 裡自己裝一次；較新的 Node 已經裝過，再裝一次沒有影響。
 */

import { register } from 'tsx/esm/api';

register();
await import('./turn-stats-worker.ts');
