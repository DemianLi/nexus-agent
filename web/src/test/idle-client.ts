import type { Event, WireClient } from '@nexus/wire';

/** 最小的假 client：下行送完 `events` 就掛著不收、歷史是空的、沒有斜線命令。`extra` 補上或換掉 method。 */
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
