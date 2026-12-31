import type { UsageStatsReady } from '@nexus/wire';
import { Check } from 'lucide-react';
import { useDeferredValue, useId, useState } from 'react';
import type { ReactNode } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  topicName,
  UNLABELED,
  unreadableCount,
  type Conditions,
  type DateRange,
  type Fetch,
  type Jump,
} from '@/features/conversation-search';
import { asOfText, GRAIN_LABEL, openLabel, STATS_COPY } from '@/features/usage-stats/copy';
import { bucketsOf, GRAINS } from '@/features/usage-stats/trend';
import type { Grain } from '@/features/usage-stats/trend';
import { TrendChart } from '@/features/usage-stats/trend-chart';
import { useStats } from '@/features/usage-stats/use-stats';
import { durationText } from '@/shared/lib/duration';

/** 打開對話檢索，看這幾題。`dates` 省略是整段期間。 */
type Open = (expected: number, conditions?: Partial<Conditions>, dates?: DateRange) => void;

const percent = new Intl.NumberFormat('zh-TW', { style: 'percent', maximumFractionDigits: 1 });

const sum = (counts: readonly number[]): number => counts.reduce((total, each) => total + each, 0);

/**
 * 「統計」那一格。數字全部來自同一次查詢，按任何一個題數都帶著那一刻過去檢索。
 *
 * @param active - 看得見。
 * @param dates - 日期條件；換了日期才是新的一個。
 * @param dayOf - 一個時刻是哪一天，照 serve 的時區。
 * @param onOpen - 按了一個題數；第二格是圖上那一格的日期，不是圖上的就沒有。
 * @param revision - 見 {@link useStats}。
 * @param manage - 排行右上角的「管理標籤」。
 * @param backfill - 排行下面的補貼，給它這一次的日期與截止時間，次數才會跟旁邊的「未標記」同一刻。
 */
export function UsageStats({
  active,
  dates,
  dateField,
  timeZone,
  dayOf,
  revision,
  manage,
  backfill,
  fetch,
  onOpen,
  onSignedOut,
}: {
  readonly active: boolean;
  readonly dates: () => DateRange;
  readonly dateField: ReactNode;
  readonly timeZone: string;
  readonly dayOf: (at: number) => string;
  readonly revision: number;
  readonly manage: ReactNode;
  readonly backfill: (window: { range: DateRange; askedBefore: number }) => ReactNode;
  readonly fetch?: Fetch;
  readonly onOpen: (jump: Jump, bucket: DateRange | undefined) => void;
  readonly onSignedOut: () => void;
}) {
  const { state, refresh } = useStats({ active, dates, revision, fetch, onSignedOut });
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 p-4">
        {dateField}
        <div aria-live="polite" className="empty:hidden">
          {(state.kind === 'loading' || state.kind === 'building') && (
            <p className="text-tip text-muted-foreground">
              {state.kind === 'building' ? state.text : STATS_COPY.loading}
            </p>
          )}
        </div>
        {state.kind === 'failed' && (
          <div className="flex flex-col items-start gap-2">
            <p role="alert" className="text-tip text-destructive">
              {state.text}
            </p>
            <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={refresh}>
              {STATS_COPY.retry}
            </Button>
          </div>
        )}
        {state.kind === 'ready' && (
          <Numbers
            stats={state.stats}
            range={state.range}
            today={dayOf(state.stats.asOf)}
            timeZone={timeZone}
            manage={manage}
            backfill={backfill({ range: state.range, askedBefore: state.stats.asOf })}
            onRefresh={refresh}
            onOpen={(expected, conditions = {}, bucket) =>
              onOpen(
                {
                  conditions,
                  dates: bucket ?? state.range,
                  askedBefore: state.stats.asOf,
                  expected,
                },
                bucket,
              )
            }
          />
        )}
      </div>
    </div>
  );
}

export function Numbers({
  stats,
  range,
  today,
  timeZone,
  manage,
  backfill,
  onRefresh,
  onOpen,
}: {
  readonly stats: UsageStatsReady;
  readonly range: DateRange;
  readonly today: string;
  readonly timeZone: string;
  readonly manage?: ReactNode;
  readonly backfill?: ReactNode;
  readonly onRefresh: () => void;
  readonly onOpen: Open;
}) {
  // 四個大數字先畫出來，趨勢圖與排行下一輪再畫。
  const detailed = useDeferredValue(true, false);
  const { unreadable, unflushed, labeling, turns } = stats;
  const missing = unreadable + unflushed > 0;
  const notes = [
    !labeling && STATS_COPY.labelingOff,
    unreadable > 0 && unreadableCount(unreadable),
    unflushed > 0 && STATS_COPY.unflushed,
  ].filter((note) => note !== false);
  const asOf = new Intl.DateTimeFormat('zh-TW', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone,
  }).format(stats.asOf);
  return (
    <>
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-3">
          <p className="text-tip text-muted-foreground">{asOfText(asOf)}</p>
          <Button type="button" variant="ghost" className="h-11 lg:h-7" onClick={onRefresh}>
            {STATS_COPY.refresh}
          </Button>
        </div>
        {notes.map((note) => (
          <p key={note} className="text-tip text-muted-foreground">
            {note}
          </p>
        ))}
      </div>
      {turns === 0 && missing ? (
        <p className="text-body">{STATS_COPY.noneReadable}</p>
      ) : (
        <>
          <Headline stats={stats} onOpen={onOpen} />
          {detailed && (
            <>
              <Trend trend={stats.trend} range={range} today={today} onOpen={onOpen} />
              <Topics stats={stats} manage={manage} backfill={backfill} onOpen={onOpen} />
              <More stats={stats} onOpen={onOpen} />
            </>
          )}
        </>
      )}
    </>
  );
}

/** 一個點得過去的題數。 */
function Count({
  what,
  turns,
  big = false,
  onOpen,
}: {
  readonly what: string;
  readonly turns: number;
  readonly big?: boolean;
  readonly onOpen: () => void;
}) {
  return (
    <Button
      type="button"
      variant="link"
      className="h-11 min-w-11 px-1 tabular-nums underline lg:h-7 lg:min-w-7"
      aria-label={openLabel(what, turns)}
      onClick={onOpen}
    >
      <span className={big ? 'text-stat' : 'text-ui'}>{turns}</span>
    </Button>
  );
}

function Section({
  title,
  corner,
  children,
}: {
  readonly title: string;
  /** 標題那一行右邊的東西。 */
  readonly corner?: ReactNode;
  readonly children: ReactNode;
}) {
  const id = useId();
  const heading = (
    <h3 id={id} className="text-ui font-medium">
      {title}
    </h3>
  );
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
      {corner === undefined ? (
        heading
      ) : (
        <div className="flex items-center justify-between gap-2">
          {heading}
          {corner}
        </div>
      )}
      {children}
    </section>
  );
}

function NoData() {
  return <p className="text-tip text-muted-foreground">{STATS_COPY.noData}</p>;
}

function Headline({ stats, onOpen }: { readonly stats: UsageStatsReady; readonly onOpen: Open }) {
  const { outcomes, statuses, users } = stats;
  const closed = sum([outcomes.completed, outcomes.failed, outcomes.interrupted]);
  const judged = sum([statuses.answered, statuses.partial, statuses.unanswered]);
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-6 lg:grid-cols-4">
      <Section title={STATS_COPY.turns}>
        <p className="text-ui">
          <Count
            what={STATS_COPY.turns}
            turns={stats.turns}
            big
            onOpen={() => onOpen(stats.turns)}
          />
          次
        </p>
      </Section>
      <Section title={STATS_COPY.users}>
        <p className="flex flex-wrap items-baseline gap-x-3 text-ui tabular-nums">
          <span>
            帳號 <span className="text-stat">{users.accounts}</span> 人
          </span>
          <span>
            嵌入 <span className="text-stat">{users.embeds}</span> 人
          </span>
        </p>
      </Section>
      <Section title={STATS_COPY.completed}>
        {closed === 0 ? (
          <NoData />
        ) : (
          <Ratio
            part={
              <Count
                what={STATS_COPY.done}
                turns={outcomes.completed}
                onOpen={() => onOpen(outcomes.completed, { outcomes: ['completed'] })}
              />
            }
            whole={
              <Count
                what={STATS_COPY.closed}
                turns={closed}
                onOpen={() => onOpen(closed, { outcomes: ['completed', 'failed', 'interrupted'] })}
              />
            }
            value={outcomes.completed / closed}
          />
        )}
      </Section>
      <Section title={STATS_COPY.unanswered}>
        {judged === 0 ? (
          <NoData />
        ) : (
          <>
            <Ratio
              part={
                <Count
                  what={STATS_COPY.unansweredCount}
                  turns={statuses.unanswered}
                  onOpen={() => onOpen(statuses.unanswered, { statuses: ['unanswered'] })}
                />
              }
              whole={
                <Count
                  what={STATS_COPY.judged}
                  turns={judged}
                  onOpen={() => onOpen(judged, { statuses: ['answered', 'partial', 'unanswered'] })}
                />
              }
              value={statuses.unanswered / judged}
            />
            <p className="text-tip text-muted-foreground">
              {STATS_COPY.partial}
              <Count
                what={STATS_COPY.partial}
                turns={statuses.partial}
                onOpen={() => onOpen(statuses.partial, { statuses: ['partial'] })}
              />
            </p>
          </>
        )}
      </Section>
    </div>
  );
}

function Ratio({
  value,
  part,
  whole,
}: {
  readonly value: number;
  readonly part: ReactNode;
  readonly whole: ReactNode;
}) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 tabular-nums">
      <span className="text-stat">{percent.format(value)}</span>
      <span className="text-ui text-muted-foreground">
        {part}／{whole}
      </span>
    </p>
  );
}

function Trend({
  trend,
  range,
  today,
  onOpen,
}: {
  readonly trend: UsageStatsReady['trend'];
  readonly range: DateRange;
  readonly today: string;
  readonly onOpen: Open;
}) {
  const [grain, setGrain] = useState<Grain>('day');
  const buckets = bucketsOf(trend, grain, range, today);
  return (
    <Section title={STATS_COPY.trend}>
      <div role="group" aria-label={STATS_COPY.grain} className="flex gap-2">
        {GRAINS.map((each) => (
          <Button
            key={each}
            type="button"
            variant={each === grain ? 'secondary' : 'outline'}
            className="h-11 lg:h-9"
            aria-pressed={each === grain}
            onClick={() => setGrain(each)}
          >
            {each === grain && <Check aria-hidden />}
            {GRAIN_LABEL[each]}
          </Button>
        ))}
      </div>
      {buckets === undefined || buckets.length === 0 ? (
        <p className="text-tip text-muted-foreground">
          {buckets === undefined ? STATS_COPY.tooLong : STATS_COPY.noTrend}
        </p>
      ) : (
        <TrendChart
          // 換了粒度或日期，選到的那一格就不是同一格了。
          key={`${grain} ${buckets[0]!.from} ${String(buckets.length)}`}
          buckets={buckets}
          grain={grain}
          onOpen={({ from, to, turns }) => onOpen(turns, {}, { from, to })}
        />
      )}
    </Section>
  );
}

function Topics({
  stats,
  manage,
  backfill,
  onOpen,
}: {
  readonly stats: UsageStatsReady;
  readonly manage: ReactNode;
  readonly backfill: ReactNode;
  readonly onOpen: Open;
}) {
  const { topics, unlabeledTurns, turns } = stats;
  return (
    <Section title={STATS_COPY.topics} corner={manage}>
      {topics.length === 0 ? (
        <NoData />
      ) : (
        <>
          <table className="w-full table-fixed text-ui">
            <thead className="text-muted-foreground">
              <tr className="border-b">
                <th scope="col" className="w-2/5 py-2 text-left font-medium">
                  {STATS_COPY.topic}
                </th>
                {[STATS_COPY.count, STATS_COPY.share, STATS_COPY.unansweredCount].map((name) => (
                  <th key={name} scope="col" className="py-2 text-right font-medium">
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {topics.map(({ id, label, disabled, turns: count, unanswered }) => {
                const name = topicName([{ id, label: label ?? id }], id);
                return (
                  <tr key={id} className="border-b">
                    <th scope="row" className="py-1 text-left font-normal break-words">
                      {name}
                      {disabled && (
                        <Badge variant="outline" className="ml-2">
                          {STATS_COPY.disabled}
                        </Badge>
                      )}
                    </th>
                    <td className="py-1 text-right">
                      <Count
                        what={name}
                        turns={count}
                        onOpen={() => onOpen(count, { topics: [id] })}
                      />
                    </td>
                    <td className="py-1 text-right">{percent.format(count / turns)}</td>
                    <td className="py-1 text-right">
                      <Count
                        what={`${name}${STATS_COPY.unansweredCount}`}
                        turns={unanswered}
                        onOpen={() =>
                          onOpen(unanswered, { topics: [id], statuses: ['unanswered'] })
                        }
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="text-tip text-muted-foreground">{STATS_COPY.overlap}</p>
        </>
      )}
      <p className="text-tip text-muted-foreground">
        有
        <Count
          what={STATS_COPY.unlabeled}
          turns={unlabeledTurns}
          onOpen={() => onOpen(unlabeledTurns, { topics: [UNLABELED] })}
        />
        題未標記
      </p>
      {backfill}
    </Section>
  );
}

function More({ stats, onOpen }: { readonly stats: UsageStatsReady; readonly onOpen: Open }) {
  const { outcomes, ratings, unattributedTurns, medianWaitMs } = stats;
  const counts: readonly (readonly [string, number, Partial<Conditions>])[] = [
    [STATS_COPY.failed, outcomes.failed, { outcomes: ['failed'] }],
    [STATS_COPY.interrupted, outcomes.interrupted, { outcomes: ['interrupted'] }],
    [STATS_COPY.positive, ratings.positive, { ratings: ['positive'] }],
    [STATS_COPY.negative, ratings.negative, { ratings: ['negative'] }],
    [STATS_COPY.unattributed, unattributedTurns, { owners: ['none'] }],
  ];
  return (
    <Section title={STATS_COPY.more}>
      <dl className="flex flex-wrap items-center gap-x-6 gap-y-1 text-tip text-muted-foreground">
        {counts.map(([name, turns, conditions]) => (
          <div key={name} className="flex items-center">
            <dt>{name}</dt>
            <dd>
              <Count what={name} turns={turns} onOpen={() => onOpen(turns, conditions)} />
            </dd>
          </div>
        ))}
        <div className="flex items-center gap-1">
          <dt>{STATS_COPY.median}</dt>
          <dd className="text-ui text-foreground">
            {medianWaitMs === null ? STATS_COPY.noData : durationText(medianWaitMs)}
          </dd>
        </div>
      </dl>
    </Section>
  );
}
