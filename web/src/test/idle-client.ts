import type { Event, WireClient } from '@nexus/wire';
import { stubClient, type StubMethods } from './stub-client';

export function idleClient(
  events: readonly Event[] = [],
  extra: StubMethods = {},
): WireClient {
  return stubClient({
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
  });
}
