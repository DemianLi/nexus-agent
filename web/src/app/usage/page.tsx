import { useCallback, useEffect, useRef, useState } from 'react';

import { DateField } from '@/app/usage/date-field';
import { DEFAULT_DATES, rangeOf, todayIn } from '@/app/usage/dates';
import type { DateChoice } from '@/app/usage/dates';
import { Button } from '@/components/ui/button';
import { listAccounts } from '@/features/account-admin';
import {
  ConversationSearch,
  failureText,
  readSettings,
  SEARCH_COPY,
  type DateRange,
  type Jump,
} from '@/features/conversation-search';
import {
  AddTopic,
  BackfillPanel,
  TopicManager,
  useBackfill,
  type TopicsChange,
} from '@/features/topic-admin';
import { STATS_COPY, UsageStats } from '@/features/usage-stats';

type Settings =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly text: string }
  | { readonly kind: 'ready'; readonly timeZone: string };

type Tab = 'stats' | 'search';

const TABS: readonly { readonly id: Tab; readonly label: string }[] = [
  { id: 'stats', label: STATS_COPY.heading },
  { id: 'search', label: SEARCH_COPY.heading },
];

interface View {
  readonly tab: Tab;
  /** 統計的日期。檢索還沒查過時也用它。 */
  readonly dates: DateChoice;
  /** 檢索查過之後自己的日期：結果是照它查的，在統計換日期不能動到它。 */
  readonly searchDates?: DateChoice;
  readonly jump?: Jump;
}

/** 「使用統計」那一頁的內容。日期放在這一層，頁裡的每一格共用。 */
export function UsagePage({
  fetch,
  onSignedOut,
}: {
  readonly fetch?: typeof globalThis.fetch;
  readonly onSignedOut: () => void;
}) {
  const [settings, setSettings] = useState<Settings>({ kind: 'loading' });
  const [accounts, setAccounts] = useState<readonly string[]>([]);
  const load = useCallback(async (): Promise<void> => {
    setSettings({ kind: 'loading' });
    const result = await readSettings(fetch);
    if (result.kind === 'ok') {
      return setSettings({ kind: 'ready', timeZone: result.value.timeZone });
    }
    if (result.failure === 'signed-out') return onSignedOut();
    setSettings({ kind: 'failed', text: failureText(result) });
  }, [fetch, onSignedOut]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    // 只是輸入時的建議，讀不到就沒有建議。
    void listAccounts(fetch).then((result) => {
      if (result.kind === 'ok') setAccounts(result.value.accounts.map(({ id }) => id));
    });
  }, [fetch]);

  if (settings.kind === 'loading') {
    return <p className="p-4 text-tip text-muted-foreground">{SEARCH_COPY.loadingPage}</p>;
  }
  if (settings.kind === 'failed') {
    return (
      <div className="flex flex-col items-start gap-2 p-4">
        <p role="alert" className="text-tip text-destructive">
          {settings.text}
        </p>
        <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={() => void load()}>
          {SEARCH_COPY.retry}
        </Button>
      </div>
    );
  }
  return (
    <Tabs
      timeZone={settings.timeZone}
      accounts={accounts}
      {...(fetch === undefined ? {} : { fetch })}
      onSignedOut={onSignedOut}
    />
  );
}

/** 兩格都一直掛著：切走再回來，檢索的條件、結果與捲動位置都在。 */
function Tabs({
  timeZone,
  accounts,
  fetch,
  onSignedOut,
}: {
  readonly timeZone: string;
  readonly accounts: readonly string[];
  readonly fetch?: typeof globalThis.fetch;
  readonly onSignedOut: () => void;
}) {
  const [{ tab, dates, searchDates = dates, jump }, setView] = useState<View>({
    tab: 'stats',
    dates: DEFAULT_DATES,
  });
  const range = useCallback(() => rangeOf(dates, timeZone, Date.now()), [dates, timeZone]);
  const select = (next: Tab): void => setView((was) => ({ ...was, tab: next }));
  const open = (next: Jump, bucket: DateRange | undefined): void =>
    setView((was) => ({
      tab: 'search',
      dates: was.dates,
      searchDates:
        bucket === undefined ? was.dates : { preset: 'custom', from: '', to: '', ...bucket },
      jump: next,
    }));
  const chips = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  useEffect(() => {
    // 按的那個題數跟著統計那一格藏起來了，焦點放到換過去的分頁。
    if (jump !== undefined) chips.current.search?.focus();
  }, [jump]);
  // 只畫在看得見的那一格。
  const dateField = (choice: DateChoice, onChange: (choice: DateChoice) => void) => (
    <DateField choice={choice} timeZone={timeZone} onChange={onChange} />
  );
  // 在這一頁改了標籤：`topics` 是清單變了，`labels` 是有題目換了標籤。兩格各自照它重查。
  const [revision, setRevision] = useState({ topics: 0, labels: 0 });
  const relabeled = useCallback(
    () => setRevision((was) => ({ ...was, labels: was.labels + 1 })),
    [],
  );
  const topicsChanged = (change: TopicsChange): void =>
    setRevision((was) => ({
      topics: was.topics + 1,
      labels: was.labels + (change.relabeled ? 1 : 0),
    }));
  const access = { onSignedOut, ...(fetch === undefined ? {} : { fetch }) };
  const backfill = useBackfill({ ...access, onEnded: relabeled });
  const shared = { timeZone, ...access };
  return (
    <>
      <div role="tablist" aria-label="使用統計的分頁" className="flex shrink-0 gap-1 px-4 pt-3">
        {TABS.map(({ id, label }) => (
          <Button
            key={id}
            ref={(node) => {
              chips.current[id] = node;
            }}
            type="button"
            role="tab"
            id={`usage-tab-${id}`}
            aria-controls={`usage-panel-${id}`}
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            variant={tab === id ? 'secondary' : 'ghost'}
            className="h-11 lg:h-9"
            onClick={() => select(id)}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              const other = id === 'stats' ? 'search' : 'stats';
              select(other);
              chips.current[other]?.focus();
            }}
          >
            {label}
          </Button>
        ))}
      </div>
      {TABS.map(({ id }) => (
        <div
          key={id}
          role="tabpanel"
          id={`usage-panel-${id}`}
          aria-labelledby={`usage-tab-${id}`}
          hidden={tab !== id}
          className="flex min-h-0 flex-1 flex-col"
        >
          {id === 'stats' ? (
            <UsageStats
              {...shared}
              dateField={
                tab === id &&
                dateField(dates, (choice) => setView((was) => ({ ...was, dates: choice })))
              }
              active={tab === id}
              dates={range}
              dayOf={(at) => todayIn(timeZone, at)}
              revision={revision.topics + revision.labels}
              manage={<TopicManager {...access} onChanged={topicsChanged} />}
              backfill={(window) => (
                <BackfillPanel
                  {...access}
                  backfill={backfill}
                  window={window}
                  formatDay={(at) => todayIn(timeZone, at).replaceAll('-', '/')}
                />
              )}
              onOpen={open}
            />
          ) : (
            <ConversationSearch
              {...shared}
              dateField={
                tab === id &&
                dateField(searchDates, (choice) =>
                  setView(({ searchDates: own }) => ({
                    tab: id,
                    dates: choice,
                    ...(own !== undefined && { searchDates: choice }),
                  })),
                )
              }
              dates={() => rangeOf(searchDates, timeZone, Date.now())}
              accounts={accounts}
              jump={jump}
              active={tab === id}
              revision={revision}
              besideOther={<AddTopic {...access} onChanged={topicsChanged} />}
              onSearch={() =>
                setView((was) => ({ ...was, searchDates: was.searchDates ?? was.dates }))
              }
              onEdit={() => setView(withoutJump)}
            />
          )}
        </div>
      ))}
    </>
  );
}

function withoutJump({ jump: _jump, ...rest }: View): View {
  return rest;
}
