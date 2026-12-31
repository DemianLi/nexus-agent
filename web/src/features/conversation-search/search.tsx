import {
  CONVERSATION_OUTCOMES,
  CONVERSATION_RATINGS,
  OTHER_TOPIC_ID,
  TURN_LABEL_STATUSES,
} from '@nexus/wire';
import type { ConversationOwner, TurnTopic } from '@nexus/wire';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { readTopics, type Fetch } from '@/features/conversation-search/api';
import { Choice } from '@/features/conversation-search/choice';
import {
  askedBeforeText,
  OUTCOME_LABEL,
  OWNER_LABEL,
  RATING_LABEL,
  SEARCH_COPY,
  STATUS_LABEL,
  topicName,
} from '@/features/conversation-search/copy';
import {
  filterOf,
  NO_CONDITIONS,
  toggled,
  toggledTopic,
  UNLABELED,
} from '@/features/conversation-search/filter';
import type { Conditions, DateRange, Jump } from '@/features/conversation-search/filter';
import { Results, Summary } from '@/features/conversation-search/results';
import type { Target } from '@/features/conversation-search/results';
import { failureText, useSearch } from '@/features/conversation-search/use-search';
import { ConversationViewer } from '@/features/conversation-search/viewer';

const OWNER_KINDS: readonly ConversationOwner['kind'][] = ['account', 'embed', 'none'];

const optionsOf = <T extends string>(values: readonly T[], labels: Readonly<Record<T, string>>) =>
  values.map((value) => ({ value, label: labels[value] }));

/**
 * 「對話檢索」那一格：條件、結果、唯讀檢視。按了「查詢」才查（每一批別人的對話都會記稽核，不在打開時先查一次）。
 *
 * @param dates - 按下查詢那一刻的日期條件。
 * @param dateField - 日期那一欄，由頁面給：跟統計共用。
 * @param accounts - 使用者那一欄的建議。
 * @param jump - 從統計的一個題數點過來的：換成一個新的就填好同樣的條件、直接查，日期照它的。
 * @param onSearch - 按了查詢，照現在的日期查。
 * @param onEdit - 改了條件，跟那個題數不是同一件事了：頁面要把 `jump` 拿掉。
 * @param active - 看得見。
 * @param revision - 在別的地方改了標籤：`topics` 變了重讀清單；`labels` 變了（題目換了標籤）把查過的那一次照原樣再查一次，
 *   等看得見才查，因為每一批都會記稽核。
 * @param besideOther - 條件裡有「其他」而且查到了，擺在結果上面。
 */
export function ConversationSearch({
  dates,
  dateField,
  timeZone,
  accounts,
  jump,
  onSearch,
  onEdit,
  active,
  revision,
  besideOther,
  fetch,
  onSignedOut,
}: {
  readonly dates: () => DateRange;
  readonly dateField: ReactNode;
  readonly timeZone: string;
  readonly accounts: readonly string[];
  readonly jump: Jump | undefined;
  readonly onSearch: () => void;
  readonly onEdit: () => void;
  readonly active: boolean;
  readonly revision: { readonly topics: number; readonly labels: number };
  readonly besideOther?: ReactNode;
  readonly fetch?: Fetch;
  readonly onSignedOut: () => void;
}) {
  const [conditions, setConditions] = useState<Conditions>(NO_CONDITIONS);
  const change = (next: Partial<Conditions>): void => {
    setConditions((was) => ({ ...was, ...next }));
    onEdit();
  };
  const [topics, setTopics] = useState<readonly TurnTopic[]>([]);
  const [topicsError, setTopicsError] = useState('');
  useEffect(() => {
    let mounted = true;
    void readTopics(fetch).then((result) => {
      if (!mounted) return;
      if (result.kind === 'ok') {
        setTopics(result.value.topics);
        setTopicsError('');
      } else if (result.failure === 'signed-out') onSignedOut();
      else setTopicsError(`標籤清單讀不到：${failureText(result)}`);
    });
    return () => {
      mounted = false;
    };
  }, [fetch, onSignedOut, revision.topics]);
  const formatTime = useMemo(() => {
    const format = new Intl.DateTimeFormat('zh-TW', {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone,
    });
    return (at: number) => format.format(at);
  }, [timeZone]);

  const { state, search, more } = useSearch({ fetch, onSignedOut });
  const [target, setTarget] = useState<Target>();
  /** 最後送的那一次，與那時的標籤是哪一版。 */
  const sent = useRef<{ readonly again: () => void; readonly labels: number }>(undefined);
  const submit = (wanted: Conditions): void => {
    const filter =
      jump === undefined
        ? filterOf(wanted, dates())
        : { ...filterOf(wanted, jump.dates), askedBefore: jump.askedBefore };
    const again = () => void search(filter, jump?.expected);
    sent.current = { again, labels: revision.labels };
    again();
  };
  useEffect(() => {
    const last = sent.current;
    if (!active || last === undefined || last.labels === revision.labels) return;
    sent.current = { ...last, labels: revision.labels };
    last.again();
  }, [active, revision.labels]);
  const latest = useRef(submit);
  useLayoutEffect(() => {
    latest.current = submit;
  });
  /** 從哪一顆鈕打開的：回來時焦點還給它。 */
  const opener = useRef<HTMLElement>(null);
  useEffect(() => {
    if (target !== undefined) return;
    opener.current?.focus({ preventScroll: true });
    opener.current = null;
  }, [target]);
  // 畫出來之前就換掉：不先閃一下上一次的結果。
  useLayoutEffect(() => {
    if (jump === undefined) return;
    const wanted = { ...NO_CONDITIONS, ...jump.conditions };
    setConditions(wanted);
    // 上一次打開的唯讀檢視蓋在結果上，換了查詢就收掉，焦點不回去。
    opener.current = null;
    setTarget(undefined);
    latest.current(wanted);
  }, [jump]);
  const ids = { user: useId(), accounts: useId(), keyword: useId() };

  return (
    <div className="relative min-h-0 flex-1">
      {/* 唯讀檢視蓋在上面，結果不卸載：捲到哪、展開了哪幾列都還在。 */}
      <div className="h-full overflow-y-auto" inert={target !== undefined}>
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 p-4">
          <form
            aria-label={SEARCH_COPY.form}
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              onSearch();
              submit(conditions);
            }}
          >
            {dateField}
            {jump !== undefined && (
              <p className="text-tip text-muted-foreground">
                {askedBeforeText(formatTime(jump.askedBefore))}
              </p>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1.5">
                <label htmlFor={ids.keyword} className="text-ui font-medium">
                  {SEARCH_COPY.keyword}
                </label>
                <Input
                  id={ids.keyword}
                  type="search"
                  className="h-11 lg:h-9"
                  value={conditions.keyword}
                  onChange={(event) => change({ keyword: event.target.value })}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <label htmlFor={ids.user} className="text-ui font-medium">
                  {SEARCH_COPY.user}
                </label>
                <Input
                  id={ids.user}
                  list={ids.accounts}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className="h-11 lg:h-9"
                  value={conditions.user}
                  onChange={(event) => change({ user: event.target.value })}
                />
                <datalist id={ids.accounts}>
                  {accounts.map((id) => (
                    <option key={id} value={id} />
                  ))}
                </datalist>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Choice
                label={SEARCH_COPY.topics}
                options={[
                  { value: UNLABELED, label: SEARCH_COPY.unlabeled },
                  ...topics
                    .filter((topic) => topic.mergedInto === undefined)
                    .map(({ id, label, disabled }) => ({
                      value: id,
                      label: disabled === true ? `${label}（已停用）` : label,
                    })),
                  { value: OTHER_TOPIC_ID, label: topicName(topics, OTHER_TOPIC_ID) },
                ]}
                selected={conditions.topics}
                onToggle={(id) => change({ topics: toggledTopic(conditions.topics, id) })}
              />
              <Choice
                label={SEARCH_COPY.outcomes}
                options={optionsOf(CONVERSATION_OUTCOMES, OUTCOME_LABEL)}
                selected={conditions.outcomes}
                onToggle={(value) =>
                  change({
                    outcomes: toggled<string>(conditions.outcomes, value) as Conditions['outcomes'],
                  })
                }
              />
              <Choice
                label={SEARCH_COPY.statuses}
                options={optionsOf(TURN_LABEL_STATUSES, STATUS_LABEL)}
                selected={conditions.statuses}
                onToggle={(value) =>
                  change({
                    statuses: toggled<string>(conditions.statuses, value) as Conditions['statuses'],
                  })
                }
              />
              <Choice
                label={SEARCH_COPY.ratings}
                options={optionsOf(CONVERSATION_RATINGS, RATING_LABEL)}
                selected={conditions.ratings}
                onToggle={(value) =>
                  change({
                    ratings: toggled<string>(conditions.ratings, value) as Conditions['ratings'],
                  })
                }
              />
              <Choice
                label={SEARCH_COPY.owners}
                options={optionsOf(OWNER_KINDS, OWNER_LABEL)}
                selected={conditions.owners}
                disabled={conditions.user.trim() !== ''}
                onToggle={(value) =>
                  change({
                    owners: toggled<string>(conditions.owners, value) as Conditions['owners'],
                  })
                }
              />
            </div>
            {topicsError !== '' && <p className="text-tip text-destructive">{topicsError}</p>}
            <Button type="submit" className="h-11 self-start lg:h-9">
              {SEARCH_COPY.submit}
            </Button>
          </form>
          {/* 查詢的進度與題數，常駐才報讀得到。 */}
          <div aria-live="polite" className="empty:hidden">
            {(state.kind === 'searching' || state.kind === 'building') && (
              <p className="text-tip text-muted-foreground">
                {state.kind === 'building' ? state.text : SEARCH_COPY.searching}
              </p>
            )}
            {state.kind === 'ready' && <Summary state={state} />}
          </div>
          {state.kind === 'failed' && (
            <p role="alert" className="text-tip text-destructive">
              {state.text}
            </p>
          )}
          {state.kind === 'ready' && conditions.topics.includes(OTHER_TOPIC_ID) && besideOther}
          {state.kind === 'ready' && (
            <Results
              key={state.searchId}
              state={state}
              topics={topics}
              formatTime={formatTime}
              fetch={fetch}
              onMore={() => void more()}
              onOpen={(next) => {
                opener.current = document.activeElement as HTMLElement | null;
                setTarget(next);
              }}
              onSignedOut={onSignedOut}
            />
          )}
        </div>
      </div>
      {target !== undefined && (
        <ConversationViewer
          target={target}
          fetch={fetch}
          onBack={() => setTarget(undefined)}
          onSignedOut={onSignedOut}
        />
      )}
    </div>
  );
}
