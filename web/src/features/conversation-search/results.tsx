import type { ConversationHit, TurnTopic } from '@nexus/wire';
import { useEffect, useRef, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Chevron } from '@/shared/blocks/chevron';
import type { Fetch } from '@/features/conversation-search/api';
import {
  changedSince,
  matchedCount,
  outOfScope,
  ownerText,
  SEARCH_COPY,
  topicName,
  turnCount,
  unreadableCount,
} from '@/features/conversation-search/copy';
import { MatchedTurns } from '@/features/conversation-search/turns';
import type { SearchState } from '@/features/conversation-search/use-search';

/** 要打開哪一段、捲到哪一題。 */
export interface Target {
  readonly threadId: string;
  readonly turnSeq: number;
}

type Ready = Extract<SearchState, { kind: 'ready' }>;

/** 整次查詢的題數，與這個數字少算了什麼。 */
export function Summary({ state: { summary, keyed, expected } }: { readonly state: Ready }) {
  const notes = [
    expected !== undefined &&
      summary.turns + (summary.outOfScopeTurns ?? 0) !== expected &&
      changedSince(expected),
    summary.restricted && keyed && SEARCH_COPY.onlyReadable,
    (summary.outOfScopeTurns ?? 0) > 0 && outOfScope(summary.outOfScopeTurns ?? 0),
    summary.unreadable > 0 && unreadableCount(summary.unreadable),
    summary.unflushed > 0 && SEARCH_COPY.unflushed,
  ].filter((note) => note !== false);
  return (
    <div className="flex flex-col gap-1">
      <p className="text-body font-medium">
        {summary.turns === 0 ? SEARCH_COPY.empty : turnCount(summary.turns, summary.conversations)}
      </p>
      {notes.map((note) => (
        <p key={note} className="text-tip text-muted-foreground">
          {note}
        </p>
      ))}
    </div>
  );
}

export function Results({
  state,
  topics,
  formatTime,
  fetch,
  onMore,
  onOpen,
  onSignedOut,
}: {
  readonly state: Ready;
  readonly topics: readonly TurnTopic[];
  readonly formatTime: (at: number) => string;
  readonly fetch?: Fetch | undefined;
  readonly onMore: () => void;
  readonly onOpen: (target: Target) => void;
  readonly onSignedOut: () => void;
}) {
  const { items, nextOffset, loading, error } = state;
  return (
    <div className="flex flex-col gap-3">
      {items.length > 0 && (
        <ul role="list" aria-label={SEARCH_COPY.results} className="flex flex-col divide-y">
          {items.map((hit) => (
            <HitRow
              key={hit.threadId}
              hit={hit}
              searchId={state.searchId}
              topics={topics}
              formatTime={formatTime}
              fetch={fetch}
              onOpen={onOpen}
              onSignedOut={onSignedOut}
            />
          ))}
        </ul>
      )}
      {error !== undefined && (
        <p role="alert" className="text-tip text-destructive">
          {error}
        </p>
      )}
      {nextOffset !== null && (
        <LoadMore key={nextOffset} loading={loading} failed={error !== undefined} onLoad={onMore} />
      )}
    </div>
  );
}

/** 捲到看得見就自動載下一批；按鈕同時留著。上一次沒成就只等人按。 */
function LoadMore({
  loading,
  failed,
  onLoad,
}: {
  readonly loading: boolean;
  readonly failed: boolean;
  readonly onLoad: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef(onLoad);
  useEffect(() => {
    latest.current = onLoad;
  });
  useEffect(() => {
    const node = ref.current;
    if (loading || failed || node === null || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) latest.current();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [loading, failed]);
  return (
    <div ref={ref} className="flex justify-center py-2">
      <Button
        type="button"
        variant="outline"
        className="h-11 lg:h-9"
        disabled={loading}
        focusableWhenDisabled
        onClick={onLoad}
      >
        {loading ? SEARCH_COPY.loadingMore : failed ? SEARCH_COPY.retry : SEARCH_COPY.loadMore}
      </Button>
    </div>
  );
}

function HitRow({
  hit,
  searchId,
  topics,
  formatTime,
  fetch,
  onOpen,
  onSignedOut,
}: {
  readonly hit: ConversationHit;
  readonly searchId: string;
  readonly topics: readonly TurnTopic[];
  readonly formatTime: (at: number) => string;
  readonly fetch: Fetch | undefined;
  readonly onOpen: (target: Target) => void;
  readonly onSignedOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [labels, setLabels] = useState(hit.topics);
  const title = hit.title ?? SEARCH_COPY.untitled;
  const { threadId, turnSeq } = hit;
  return (
    <li className="flex flex-col gap-1.5 py-3" data-thread={threadId}>
      <Button
        type="button"
        variant="ghost"
        className="h-auto min-h-11 w-full flex-col items-start gap-1 px-2 py-1.5 text-left whitespace-normal lg:min-h-9"
        onClick={() => onOpen({ threadId, turnSeq })}
      >
        <span className="w-full truncate text-ui font-medium" title={title}>
          {title}
        </span>
        <span className="line-clamp-2 w-full text-tip font-normal break-words text-muted-foreground">
          {hit.snippet}
        </span>
      </Button>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 text-tip text-muted-foreground">
        <span className="max-w-full truncate">{ownerText(hit.owner)}</span>
        <time dateTime={new Date(hit.askedAt).toISOString()}>{formatTime(hit.askedAt)}</time>
        {hit.deleted && <Badge variant="destructive">{SEARCH_COPY.deleted}</Badge>}
        {labels.map((id) => (
          <Badge key={id} variant="outline" className="max-w-48">
            <span className="truncate">{topicName(topics, id)}</span>
          </Badge>
        ))}
        <Button
          type="button"
          variant="ghost"
          className="ml-auto h-11 lg:h-7"
          aria-expanded={open}
          aria-label={`${matchedCount(hit.matched)}：${title}`}
          onClick={() => setOpen((was) => !was)}
        >
          {matchedCount(hit.matched)}
          <Chevron open={open} />
        </Button>
      </div>
      {open && (
        <MatchedTurns
          request={{ searchId, threadId }}
          deleted={hit.deleted}
          topics={topics}
          formatTime={formatTime}
          fetch={fetch}
          onOpen={(seq) => onOpen({ threadId, turnSeq: seq })}
          onLabels={setLabels}
          onSignedOut={onSignedOut}
        />
      )}
    </li>
  );
}
