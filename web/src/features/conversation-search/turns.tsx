import type { ConversationTurn, ConversationTurnsRequest, TurnTopic } from '@nexus/wire';
import { useCallback, useEffect, useState, useRef } from 'react';
import { flushSync } from 'react-dom';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { readTurns, type Fetch } from '@/features/conversation-search/api';
import {
  buildingText,
  OUTCOME_LABEL,
  RATING_LABEL,
  SEARCH_COPY,
  STATUS_LABEL,
  topicName,
  UNAVAILABLE_TEXT,
} from '@/features/conversation-search/copy';
import { LabelEditor } from '@/features/conversation-search/label-editor';
import { failureText } from '@/features/conversation-search/use-search';
import { focusLost } from '@/shared/lib/use-focus-handoff';

type Loaded =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly text: string }
  | { readonly kind: 'ready'; readonly turns: readonly ConversationTurn[] };

/** 新的題目在前，同列上那一串的順序。 */
function topicsOf(turns: readonly ConversationTurn[]): readonly string[] {
  return [...new Set([...turns].reverse().flatMap((turn) => turn.label?.topics ?? []))];
}

/** 展開後那一段對話命中的每一題。掛上才讀，每讀一次 server 記一筆稽核。 */
export function MatchedTurns({
  request: { searchId, threadId },
  deleted,
  topics,
  formatTime,
  fetch,
  onOpen,
  onLabels,
  onSignedOut,
}: {
  readonly request: ConversationTurnsRequest;
  readonly deleted: boolean;
  readonly topics: readonly TurnTopic[];
  readonly formatTime: (at: number) => string;
  readonly fetch: Fetch | undefined;
  readonly onOpen: (turnSeq: number) => void;
  readonly onLabels: (topics: readonly string[]) => void;
  readonly onSignedOut: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });
  /** 現在畫的那幾題。存標籤的回應可能晚到、也可能好幾題同時存，不能照送出那一刻的來改。 */
  const shown = useRef<readonly ConversationTurn[]>([]);
  const load = useCallback(async () => {
    setLoaded({ kind: 'loading' });
    const result = await readTurns({ searchId, threadId }, fetch);
    if (result.kind === 'failed') {
      if (result.failure === 'signed-out') return onSignedOut();
      return setLoaded({ kind: 'failed', text: failureText(result) });
    }
    const answer = result.value;
    if (answer.state === 'ready') shown.current = answer.turns;
    setLoaded(
      answer.state === 'ready'
        ? { kind: 'ready', turns: answer.turns }
        : {
            kind: 'failed',
            text:
              answer.state === 'building'
                ? buildingText(answer.done, answer.total)
                : UNAVAILABLE_TEXT[answer.reason],
          },
    );
  }, [searchId, threadId, fetch, onSignedOut]);
  useEffect(() => {
    void load();
  }, [load]);

  if (loaded.kind === 'loading') {
    return <p className="px-2 text-tip text-muted-foreground">{SEARCH_COPY.loadingTurns}</p>;
  }
  if (loaded.kind === 'failed') {
    return (
      <div className="flex flex-wrap items-center gap-2 px-2">
        <p role="alert" className="text-tip text-destructive">
          {loaded.text}
        </p>
        <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={() => void load()}>
          {SEARCH_COPY.retry}
        </Button>
      </div>
    );
  }
  const relabel = (turnSeq: number, label: ConversationTurn['label']): void => {
    const turns = shown.current.map((turn) =>
      turn.turnSeq === turnSeq && label !== undefined ? { ...turn, label } : turn,
    );
    shown.current = turns;
    setLoaded({ kind: 'ready', turns });
    onLabels(topicsOf(turns));
  };
  return (
    <div className="flex flex-col gap-2 border-l pl-3 lg:ml-2">
      {deleted && <p className="text-tip text-muted-foreground">{SEARCH_COPY.cannotCorrect}</p>}
      <ol role="list" className="flex flex-col divide-y">
        {loaded.turns.map((turn) => (
          <TurnRow
            key={turn.turnSeq}
            turn={turn}
            threadId={threadId}
            topics={topics}
            formatTime={formatTime}
            fetch={fetch}
            onOpen={() => onOpen(turn.turnSeq)}
            onSignedOut={onSignedOut}
            {...(deleted
              ? {}
              : { onLabel: (label: ConversationTurn['label']) => relabel(turn.turnSeq, label) })}
          />
        ))}
      </ol>
    </div>
  );
}

function TurnRow({
  turn,
  threadId,
  topics,
  formatTime,
  fetch,
  onOpen,
  onLabel,
  onSignedOut,
}: {
  readonly turn: ConversationTurn;
  readonly threadId: string;
  readonly topics: readonly TurnTopic[];
  readonly formatTime: (at: number) => string;
  readonly fetch: Fetch | undefined;
  readonly onOpen: () => void;
  /** 沒給就不能更正。 */
  readonly onLabel?: (label: ConversationTurn['label']) => void;
  readonly onSignedOut: () => void;
}) {
  /** 開著的是第幾次打開的那一格；0 是沒開。 */
  const [editing, setEditing] = useState(0);
  const edits = useRef({ last: 0, open: 0, saved: 0 });
  const { label, match, outcome, question, rating } = turn;
  const correct = useRef<HTMLButtonElement>(null);
  const show = (edit: number): void => {
    edits.current.open = edit;
    flushSync(() => setEditing(edit));
  };
  const focusCorrect = () => correct.current?.focus({ preventScroll: true });
  /**
   * 第 `edit` 次打開的那一格存好了。回應可能晚到：人已經收掉、又開了一格的，新的那一格不動；
   * 焦點掉了才還，人在別處打字就不搶；比它晚存的已經畫上去，這一份就不算。
   */
  const saved = (edit: number, result: ConversationTurn['label']): void => {
    if (edits.current.open === edit) {
      show(0);
      if (focusLost()) focusCorrect();
    }
    if (edit < edits.current.saved) return;
    edits.current.saved = edit;
    onLabel?.(result);
  };
  return (
    <li className="flex flex-col gap-1.5 py-2">
      <p className="text-ui break-words">{question}</p>
      {match?.field === 'answer' && (
        <p className="text-tip break-words text-muted-foreground">{match.snippet}</p>
      )}
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-tip text-muted-foreground">
        <time dateTime={new Date(turn.askedAt).toISOString()}>{formatTime(turn.askedAt)}</time>
        <span>{OUTCOME_LABEL[outcome]}</span>
        {rating !== undefined && <span>{RATING_LABEL[rating]}</span>}
        {label === undefined ? (
          <span>{SEARCH_COPY.unlabeled}</span>
        ) : (
          <>
            <span>{STATUS_LABEL[label.status]}</span>
            {label.topics.map((id) => (
              <Badge key={id} variant="outline" className="max-w-48">
                <span className="truncate">{topicName(topics, id)}</span>
              </Badge>
            ))}
            {label.source === 'correction' && (
              <Badge variant="secondary">{SEARCH_COPY.corrected}</Badge>
            )}
          </>
        )}
      </p>
      {editing !== 0 && onLabel !== undefined ? (
        <LabelEditor
          threadId={threadId}
          turn={turn}
          topics={topics}
          fetch={fetch}
          onCancel={() => {
            show(0);
            focusCorrect();
          }}
          onSaved={(result) => saved(editing, result)}
          onSignedOut={onSignedOut}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-11 lg:h-9"
            aria-label={`${SEARCH_COPY.viewTurn}：${question}`}
            onClick={onOpen}
          >
            {SEARCH_COPY.viewTurn}
          </Button>
          {onLabel !== undefined && (
            <Button
              ref={correct}
              type="button"
              variant="outline"
              className="h-11 lg:h-9"
              aria-label={`${SEARCH_COPY.correct}：${question}`}
              onClick={() => show((edits.current.last += 1))}
            >
              {SEARCH_COPY.correct}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}
