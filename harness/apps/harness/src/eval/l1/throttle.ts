export interface L1Throttle {
  /** 出口兩個 POST 之間至少隔幾毫秒。 */
  readonly minIntervalMs: number;
  /** 一筆 trial 被 429 吃掉之後，先暫停幾毫秒。 */
  readonly backoffInitialMs: number;
  /** 連續被限，暫停加倍，封頂幾毫秒。 */
  readonly backoffMaxMs: number;
}

export const DEFAULT_L1_THROTTLE: L1Throttle = {
  minIntervalMs: 3000,
  backoffInitialMs: 30_000,
  backoffMaxMs: 240_000,
};

/** 這一筆是不是被端點 429 吃掉的資料損失。 */
export function lostToRateLimit(trial: {
  readonly pass: boolean | null;
  readonly failure?: {
    readonly reason: string;
    readonly message: string;
    readonly status?: number;
  };
}): boolean {
  const { failure } = trial;
  if (trial.pass !== null || failure === undefined) return false;
  return (
    failure.status === 429 || failure.reason === 'throttled' || /\b429\b/u.test(failure.message)
  );
}

/** 連續第 `streak` 筆（從 1 起）被 429 吃掉之後的暫停毫秒數。 */
export function backoffPauseMs(throttle: L1Throttle, streak: number): number {
  if (streak < 1 || throttle.backoffInitialMs <= 0) return 0;
  return Math.min(throttle.backoffMaxMs, throttle.backoffInitialMs * 2 ** (streak - 1));
}

export interface L1ThrottleAccount {
  readonly minIntervalMs: number;
  /** 為了 POST 間隔，出口累計排隊等了多少毫秒。 */
  readonly intervalWaitedMs: number;
  /** 退避暫停了幾次。 */
  readonly pauses: number;
  /** 退避暫停的毫秒加總。 */
  readonly pausedMs: number;
}

export interface ThrottleEstimate {
  /** 沒被限流、每筆只送 1 個 POST 時，節流的下限耗時（毫秒）。 */
  readonly shortestMs: number;
  /** 照請求數估算全部送完，POST 間隔的耗時（毫秒）。 */
  readonly byRequestsMs: number;
  /** 每一筆都被 429 吃掉時，退避另外要暫停的毫秒數（最壞情況）。 */
  readonly worstBackoffMs: number;
}

export function estimateThrottle(
  throttle: L1Throttle,
  trials: number,
  requests: number,
): ThrottleEstimate {
  let worst = 0;
  for (let streak = 1; streak <= trials; streak += 1) worst += backoffPauseMs(throttle, streak);
  return {
    shortestMs: Math.max(0, trials - 1) * throttle.minIntervalMs,
    byRequestsMs: Math.max(0, requests - 1) * throttle.minIntervalMs,
    worstBackoffMs: worst,
  };
}

const minutes = (ms: number): string =>
  ms < 60_000 ? `${(ms / 1000).toFixed(0)} 秒` : `${(ms / 60_000).toFixed(1)} 分鐘`;

export function describeThrottle(throttle: L1Throttle): string {
  return `節流：POST 之間至少隔 ${throttle.minIntervalMs} 毫秒；被 429 吃掉一筆後暫停 ${throttle.backoffInitialMs} 毫秒起，連續被限加倍、封頂 ${throttle.backoffMaxMs} 毫秒`;
}

export function formatEstimate(estimate: ThrottleEstimate): string {
  return `耗時估算（只算節流與退避，不含模型本身的時間）：最短 ${minutes(estimate.shortestMs)}（每筆 1 個 POST）｜照請求數估算送完的間隔 ${minutes(estimate.byRequestsMs)}｜若每筆都被 429 吃掉，退避另加至多 ${minutes(estimate.worstBackoffMs)}`;
}

export function formatThrottleAccount(account: L1ThrottleAccount): string {
  return `節流：POST 間隔 ${account.minIntervalMs} 毫秒，出口累計等了 ${(account.intervalWaitedMs / 1000).toFixed(1)} 秒｜退避暫停 ${account.pauses} 次，共 ${(account.pausedMs / 1000).toFixed(1)} 秒`;
}
