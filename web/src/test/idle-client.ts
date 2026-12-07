import type { Event, WireClient } from '@nexus/wire';

export function idleClient(
  events: readonly Event[] = [],
  extra: Record<string, unknown> = {},
): WireClient {
  return {
    openEvents: async () =>
      (async function* stream() {
        yield* events;
        await new Promise<void>(() => {});
      })(),
    threadHistory: async () => ({
      kind: 'ok',
      result: { events: [], firstSeq: 0, throughSeq: 0, hasMore: false, legacy: false },
    }),
    slashList: async () => ({ kind: 'ok', commands: [] }),
    ...extra,
  } as unknown as WireClient;
}
