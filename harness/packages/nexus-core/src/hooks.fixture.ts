export type Wrapper = (
  request: unknown,
  handler: (request: unknown) => Promise<unknown>,
) => Promise<unknown>;

export function wrapperOf(middleware: unknown): Wrapper {
  const wrap = (middleware as { wrapToolCall?: Wrapper }).wrapToolCall;
  if (wrap === undefined) throw new Error('這個 middleware 沒有 wrapToolCall');
  return wrap;
}

export function hookOf(
  middleware: unknown,
): (request: unknown, handler: unknown) => Promise<unknown> {
  const hook = (middleware as { wrapModelCall?: unknown }).wrapModelCall;
  if (typeof hook !== 'function') throw new Error('這個 middleware 沒有 wrapModelCall');
  return hook as (request: unknown, handler: unknown) => Promise<unknown>;
}
