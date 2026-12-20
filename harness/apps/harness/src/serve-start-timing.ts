/**
 * 暫時的量測（#4249）：`runServe` 起到可以接連線的耗時，交給測試裝的收集器。合併前拿掉。
 *
 * 沒裝收集器（產品、沒有 `serve-start-timing.setup.ts` 的測試）時什麼都不做。
 */

export interface ServeStartLaps {
  readonly laps: Record<string, number>;
}

interface Collector {
  record(laps: ServeStartLaps): void;
}

const KEY = '__nx4249ServeStart';

/** 開始量一次；回傳的函式記一個階段（自開始起的毫秒），`listen` 那一次交給收集器。 */
export function beginServeStartTiming(): (phase: string) => void {
  const collector = (globalThis as Record<string, unknown>)[KEY] as Collector | undefined;
  if (collector === undefined) return () => undefined;
  const t0 = performance.now();
  const laps: Record<string, number> = {};
  return (phase) => {
    laps[phase] = Math.round(performance.now() - t0);
    if (phase === 'listen') collector.record({ laps });
  };
}
