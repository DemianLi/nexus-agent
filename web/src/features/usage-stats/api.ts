import { USAGE_STATS_PATH } from '@nexus/wire';
import type { UsageStatsResponse } from '@nexus/wire';

import { send, type DateRange, type Fetch } from '@/features/conversation-search';

export function readUsageStats(range: DateRange, fetch: Fetch = globalThis.fetch) {
  const search = new URLSearchParams({ ...range });
  return send<UsageStatsResponse>(
    fetch,
    `${USAGE_STATS_PATH}?${search.toString()}`,
    (body) => typeof body.state === 'string',
  );
}
