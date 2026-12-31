/**
 * 統計的數字（`USAGE_STATS_PATH`，形狀見 `@nexus/wire` 的 `usage-stats.ts`）：全部從同一次 `TurnStats.query` 來，所以彼此對得上，
 * 也跟檢索同一個算法。
 *
 * @module
 */

import type { TurnTopic, UsagePoint, UsageStatsResponse } from '@nexus/wire';

import type { TurnGroup, TurnStats } from '../turn-stats/turn-stats-query.js';

const PARAMETERS: readonly string[] = ['from', 'to'];

/**
 * 查一次。
 *
 * @returns 參數不對時是說哪裡不對的那一句。
 * @throws `TurnStatsQueryError` 日期不對。
 */
export async function usageStats(
  options: {
    readonly stats: TurnStats;
    readonly topics: () => Promise<readonly TurnTopic[]>;
    readonly labeling: boolean;
  },
  search: URLSearchParams,
): Promise<UsageStatsResponse | string> {
  const extra = [...search.keys()].find((key) => !PARAMETERS.includes(key));
  if (extra !== undefined) return `統計只收日期（from、to），不收 ${extra}`;
  const result = await options.stats.query({
    filter: Object.fromEntries(search),
    groupBy: ['topic', 'day', 'week', 'month'],
  });
  if (result.state !== 'ready') return result;
  const topics = new Map((await options.topics()).map((topic) => [topic.id, topic]));
  const { totals, groups } = result;
  return {
    state: 'ready',
    asOf: result.asOf,
    labeling: options.labeling,
    unreadable: result.unreadable.length,
    unflushed: result.unflushed,
    turns: totals.turns,
    users: totals.users,
    outcomes: totals.outcomes,
    statuses: totals.statuses,
    unlabeledTurns: totals.unlabeledTurns,
    unattributedTurns: totals.unattributedTurns,
    ratings: totals.ratings,
    medianWaitMs: totals.medianWaitMs,
    topics: groups.topic!.map(({ key, turns, unanswered }) => {
      const topic = topics.get(key);
      return {
        id: key,
        ...(topic !== undefined && { label: topic.label }),
        disabled: topic?.disabled === true,
        turns,
        unanswered,
      };
    }),
    trend: {
      day: groups.day!.map(pointOf),
      week: groups.week!.map(pointOf),
      month: groups.month!.map(pointOf),
    },
  };
}

function pointOf({ key, turns, users }: TurnGroup): UsagePoint {
  return { date: key, turns, users: users.accounts + users.embeds };
}
