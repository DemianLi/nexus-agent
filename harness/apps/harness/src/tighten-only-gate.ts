/**
 * 把葉子的核准閘門包成**只能更嚴**（#3465）：宿主先跑完後面的鏈，葉子的答案只在比它嚴（deny > ask > allow）時算數，一樣嚴或較鬆
 * 就用後面那一份。葉子回 `allow` 等於沒有表態。
 *
 * 葉子拿到的 `exec`（參數深凍結的複本）與 `next()` 的結果都是複本：改它們動不到後面閘門的判定，也動不到工具實際收到的參數。
 *
 * @module
 */

import type { ToolGateDecision, ToolGateExecution, ToolGateListener } from '@nexus/tools';

const STRICTNESS: Readonly<Record<ToolGateDecision['kind'], number>> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

function frozen<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) frozen(child);
  return value;
}

/**
 * @param row - 登記這位 listener 的列，錯誤訊息用。
 * @param listener - 葉子的 listener。
 * @returns 交給宿主閘門鏈的 listener；葉子回了三種以外的決定就拋，那一次呼叫不執行。
 */
export function tightenOnlyGate(row: string, listener: ToolGateListener): ToolGateListener {
  return async (exec: ToolGateExecution, next) => {
    const later = await next();
    const copy = { name: exec.name, args: frozen(structuredClone(exec.args)), callId: exec.callId };
    const own = { ...(await listener(copy, () => Promise.resolve({ ...later }))) };
    if (!Object.hasOwn(STRICTNESS, own.kind)) {
      throw new Error(`${row} 的閘門回了不認得的決定：${String(own.kind)}`);
    }
    return STRICTNESS[own.kind] > STRICTNESS[later.kind] ? own : later;
  };
}
