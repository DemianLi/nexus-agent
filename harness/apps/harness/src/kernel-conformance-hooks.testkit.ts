export function toolExec(name: string, extra: Record<string, unknown> = {}) {
  return { name, callId: 'conformance-call', args: {}, ...extra };
}

export function stepPayload(threadId = 'conformance-thread') {
  return { threadId, step: 1, signal: new AbortController().signal };
}

export function preStepArgs(visible: readonly unknown[] = []) {
  return [visible, { configurable: {} }] as const;
}
