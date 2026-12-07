import { expect } from 'vitest';

/**
 * serve 沒圍堵那兩格比對照組多出來的東西：workspace-changes 的三位監聽者在行程載入時掛、跟這條 thread 有沒有工作區根無關
 * （沒有根的 thread 上它們原樣往內交）。langgraph 下 `agent/turn-stopping` 有監聽者，鏈上因此多一格 `nexusTurnStopping`。
 */
export function withoutIdleChangeListeners<
  T extends {
    readonly listeners: readonly { readonly event: string; readonly origin: string }[];
    readonly middleware: readonly string[];
  },
>(label: string, result: T): T {
  if (!label.startsWith('順序｜serve｜沒圍堵｜')) return result;
  const idle = (info: T['listeners'][number]): boolean =>
    info.origin === 'workspace-changes｜workspace-changes';
  expect(
    result.listeners
      .filter(idle)
      .map((info) => info.event)
      .sort(),
    label,
  ).toEqual(['agent/turn-stopping', 'tools/execute', 'tools/pre-execute']);
  expect(result.middleware.includes('nexusTurnStopping'), label).toBe(label.endsWith('langgraph'));
  return {
    ...result,
    listeners: result.listeners.filter((info) => !idle(info)),
    middleware: result.middleware.filter((name) => name !== 'nexusTurnStopping'),
  };
}
