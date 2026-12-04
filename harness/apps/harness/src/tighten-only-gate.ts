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
