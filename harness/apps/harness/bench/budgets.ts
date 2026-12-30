/**
 * `bench` 的預算。定法（[#1556](https://github.com/DemianLi/nexus-agent/issues/1556)）：同一台機器連跑至少 5 次，
 * 下限是最大值乘固定倍數（記憶體 1.2、時間 5，因為 CI 機器比較慢），上限是對應的故意弄壞那一次量到的值。
 */

/** 每條常駐 thread 的 `heapUsed` 加 `external`，位元組。 */
export const RETAINED_PER_THREAD_BUDGET_BYTES = 1.3 * 2 ** 20;

/** 全部撤完後剩下的增量，佔撤出前增量的比例。 */
export const EVICTION_RESIDUE_BUDGET_RATIO = 0.3;

/** 起動後第一次 `GET /threads`，毫秒。 */
export const FIRST_LIST_BUDGET_MS = 3_000;

/** 索引建好之後 `GET /threads` 的 p50，毫秒。 */
export const LIST_P50_BUDGET_MS = 20;

/** 統計表準備好之後，一次查詢回第一批最慢多久，毫秒（[#3951](https://github.com/DemianLi/nexus-agent/issues/3951) 驗收）。 */
export const QUERY_BUDGET_MS = 1_500;

/** 統計表在整理或連續查詢時，別的對話看見第一個字的中位數最多增加多少（同上）。 */
export const TTFT_INCREASE_BUDGET_RATIO = 0.1;
