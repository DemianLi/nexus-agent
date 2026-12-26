/**
 * 摘要連續失敗的退避：同一把鍵連續失敗幾次之後，隔幾步才再試，越隔越久、有上限。
 *
 * 鍵同切點表（{@link ./summary-cutoffs.ts | summaryCallKey}）：thread 加呼叫身分。「一步」是摘要器被呼叫一次。
 *
 * @module
 */

/** 隔幾步的上限。恢復之後最晚第 {@link MAX_SUMMARY_BACKOFF_STEPS} + 1 步會再試。 */
export const MAX_SUMMARY_BACKOFF_STEPS = 8;

/** 連續失敗 `failures` 次之後要隔幾步：1 次不隔，之後 2、4、8，封在上限。 */
const stepsAfter = (failures: number): number =>
  failures < 2 ? 0 : Math.min(2 ** (failures - 1), MAX_SUMMARY_BACKOFF_STEPS);

/** 各把鍵的連續失敗次數與還要隔幾步。沒有失敗的鍵不佔格。 */
export class SummaryBackoff {
  readonly #entries = new Map<string, { failures: number; waiting: number }>();

  /** 這一步要不要不主動摘要；要的話扣掉一步。 */
  skip(key: string): boolean {
    const entry = this.#entries.get(key);
    if (entry === undefined || entry.waiting === 0) return false;
    entry.waiting -= 1;
    return true;
  }

  /** 記一次失敗。回連續次數與接下來隔幾步。 */
  failed(key: string): { readonly failures: number; readonly waiting: number } {
    const failures = (this.#entries.get(key)?.failures ?? 0) + 1;
    const waiting = stepsAfter(failures);
    this.#entries.set(key, { failures, waiting });
    return { failures, waiting };
  }

  /** 摘要生效了：歸零。 */
  succeeded(key: string): void {
    this.#entries.delete(key);
  }
}
