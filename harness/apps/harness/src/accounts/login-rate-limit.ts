/**
 * 登入端點的速率限制：全站一個滑動時間窗，窗內最多 `max` 次嘗試，超過就拒。
 *
 * 全站一個桶、不分來源：走 unix socket 或反向代理時看不到可靠的來源位址；單一帳號的連續失敗另有鎖定（`account-store.ts`）。
 * 被拒的嘗試**不計入**窗（否則一個持續打的人會讓窗永遠不開）。
 *
 * @module
 */

export interface RateLimitDecision {
  readonly allowed: boolean;
  /** 這一次是目前這個擋住的時段裡第一次被拒：稽核只記這一次，不跟著每次被拒洗版。 */
  readonly firstRejection: boolean;
}

export class LoginRateLimit {
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  #attempts: number[] = [];
  #rejecting = false;

  constructor(max: number, windowSeconds: number, now: () => number = Date.now) {
    this.#max = max;
    this.#windowMs = windowSeconds * 1000;
    this.#now = now;
  }

  /** 收一次嘗試。 */
  take(): RateLimitDecision {
    const at = this.#now();
    const from = at - this.#windowMs;
    this.#attempts = this.#attempts.filter((time) => time > from);
    if (this.#attempts.length >= this.#max) {
      const firstRejection = !this.#rejecting;
      this.#rejecting = true;
      return { allowed: false, firstRejection };
    }
    this.#rejecting = false;
    this.#attempts.push(at);
    return { allowed: true, firstRejection: false };
  }
}
