/**
 * 等對話行程收完、放掉寫租約的共用時限。
 *
 * @module
 */

/**
 * 上限（毫秒）。監督行程收一個行程預設最久 9 秒（`--eof-grace-ms` 6 秒加 `--term-grace-ms` 3 秒），要比它長。
 * 組合模式先收對話行程再收組合行程，兩個都拖到最久會超過這個上限，那時照逾時失敗。
 */
export const WRITER_EXIT_TIMEOUT_MS = 12_000;

/** 一次刪除或一次詢問用一個：第一次要等的時候才 {@link start}，之後每一段等待共用同一個到期時刻。 */
export class WriterExitLimit {
  readonly #ms: number;
  readonly #expired = new AbortController();
  #started = false;

  constructor(ms: number = WRITER_EXIT_TIMEOUT_MS) {
    this.#ms = ms;
  }

  /** 到期才中止；還沒 {@link start} 就不會。 */
  get signal(): AbortSignal {
    return this.#expired.signal;
  }

  /** 開始計時。已經開始的不重算。 */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    setTimeout(
      () => this.#expired.abort(new Error(`${String(this.#ms)} 毫秒內沒有收完`)),
      this.#ms,
    ).unref();
  }
}
