import type { UsageStatsReady } from '@nexus/wire';
import { useCallback, useEffect, useState } from 'react';

import {
  BUILDING_POLL_MS,
  failureText,
  UNAVAILABLE_TEXT,
  type DateRange,
  type Fetch,
} from '@/features/conversation-search';
import { readUsageStats } from '@/features/usage-stats/api';
import { buildingText } from '@/features/usage-stats/copy';

export type StatsState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'building'; readonly text: string }
  | { readonly kind: 'failed'; readonly text: string }
  | {
      readonly kind: 'ready';
      /** 查的時候算出來的日期；點過去檢索照它，不照點的那一刻。 */
      readonly range: DateRange;
      readonly stats: UsageStatsReady;
    };

const LOADING: StatsState = { kind: 'loading' };

const sameRange = (left: DateRange, right: DateRange): boolean =>
  left.from === right.from && left.to === right.to;

/**
 * 看得見的時候才查：換日期查一次，切回來也再查一次（在檢索那邊更正過標籤，數字要跟著變）。同一個日期再查時先留著上一次的數字。
 *
 * @param dates - 日期條件；換了日期才是新的一個。
 * @param revision - 變了就再查一次：清單改了、補貼做完了。
 */
export function useStats({
  active,
  dates,
  revision,
  fetch,
  onSignedOut,
}: {
  readonly active: boolean;
  readonly dates: () => DateRange;
  readonly revision: number;
  readonly fetch: Fetch | undefined;
  readonly onSignedOut: () => void;
}) {
  const [state, setState] = useState<StatsState>(LOADING);
  const [asked, setAsked] = useState(0);
  const refresh = useCallback(() => setAsked((was) => was + 1), []);
  useEffect(() => {
    if (!active) return;
    let current = true;
    const range = dates();
    setState((was) => (was.kind === 'ready' && sameRange(was.range, range) ? was : LOADING));
    const load = async (): Promise<void> => {
      while (current) {
        const result = await readUsageStats(range, fetch);
        if (!current) return;
        if (result.kind === 'failed') {
          if (result.failure === 'signed-out') return onSignedOut();
          return setState({ kind: 'failed', text: failureText(result) });
        }
        const answer = result.value;
        if (answer.state === 'ready') {
          return setState({ kind: 'ready', range, stats: answer });
        }
        if (answer.state === 'unavailable') {
          return setState({ kind: 'failed', text: UNAVAILABLE_TEXT[answer.reason] });
        }
        setState({ kind: 'building', text: buildingText(answer.done, answer.total) });
        await new Promise((resolve) => setTimeout(resolve, BUILDING_POLL_MS));
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [active, dates, asked, revision, fetch, onSignedOut]);
  return { state, refresh };
}
