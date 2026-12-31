import { emptyConversation, prependEntries, reduceAll } from '@nexus/wire';
import type { ConversationHistoryResponse, ConversationState } from '@nexus/wire';
import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { readHistory, type Fetch } from '@/features/conversation-search/api';
import { ownerText, SEARCH_COPY } from '@/features/conversation-search/copy';
import type { Target } from '@/features/conversation-search/results';
import { failureText } from '@/features/conversation-search/use-search';
import { Transcript, turnEntryId } from '@/features/transcript';
import { useEscapeLayer } from '@/shared/lib/escape-layers';
import { focusLost } from '@/shared/lib/use-focus-handoff';

interface Opened extends Pick<ConversationHistoryResponse, 'title' | 'owner' | 'deleted'> {
  readonly state: ConversationState;
  readonly firstSeq: number;
  readonly throughSeq: number;
  readonly hasMore: boolean;
}

type Loaded =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly text: string }
  | {
      readonly kind: 'ready';
      readonly opened: Opened;
      readonly loading: boolean;
      readonly error?: string;
    };

const fold = (page: ConversationHistoryResponse['page']): ConversationState =>
  reduceAll(emptyConversation(), page.events);

/** 那一題還在更前面，沒讀到。 */
const before = (opened: Opened, turnSeq: number): boolean =>
  opened.hasMore && opened.firstSeq > turnSeq;

const never = (): boolean => false;

/** 一頁接在前面：更早那一頁自己從空的折。 */
function prepended(opened: Opened, { page }: ConversationHistoryResponse): Opened {
  return {
    ...opened,
    state: prependEntries(opened.state, fold(page)),
    firstSeq: page.firstSeq,
    hasMore: page.hasMore,
  };
}

/**
 * 唯讀看一段對話，捲到點進來的那一題。只畫 `Transcript`，不給它分支、評分、交付檔下載與子代理的控制，也不包會話引用與圖片的
 * context，所以附件只有檔名、沒有會改到對話的鈕。
 */
export function ConversationViewer({
  target: { threadId, turnSeq },
  fetch,
  onBack,
  onSignedOut,
}: {
  readonly target: Target;
  readonly fetch?: Fetch | undefined;
  readonly onBack: () => void;
  readonly onSignedOut: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });
  useEscapeLayer(onBack);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus(), []);

  /** 按鈕觸發的讀取一次只有一個：同一刻按兩下時還沒重畫，`loading` 擋不住，會多記一筆稽核。 */
  const busy = useRef(false);
  const once = async (read: () => Promise<void>): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    await read();
    busy.current = false;
  };
  /** 還是不是現在這一次打開。 */
  const alive = useRef((): boolean => false);

  /** 那一題離結尾太遠，一頁放不下：往前翻到它為止。中途沒成就停在讀到的地方，再試一次從那裡接著翻。 */
  const reach = useCallback(
    async (from: Opened, still: () => boolean): Promise<void> => {
      let opened = from;
      while (before(opened, turnSeq)) {
        const { firstSeq: beforeSeq, throughSeq } = opened;
        const earlier = await readHistory({ threadId, beforeSeq, throughSeq }, fetch);
        if (!still()) return;
        if (earlier.kind === 'failed') {
          if (earlier.failure === 'signed-out') return onSignedOut();
          const error = failureText(earlier);
          return setLoaded({ kind: 'ready', opened, loading: false, error });
        }
        opened = prepended(opened, earlier.value);
      }
      setLoaded({ kind: 'ready', opened, loading: false });
    },
    [threadId, turnSeq, fetch, onSignedOut],
  );
  const open = useCallback(
    async (still: () => boolean): Promise<void> => {
      setLoaded({ kind: 'loading' });
      const first = await readHistory({ threadId, turnSeq }, fetch);
      if (!still()) return;
      if (first.kind === 'failed') {
        if (first.failure === 'signed-out') return onSignedOut();
        return setLoaded({ kind: 'failed', text: failureText(first) });
      }
      const { page, title, owner, deleted } = first.value;
      await reach(
        {
          ...(title !== undefined && { title }),
          owner,
          deleted,
          state: fold(page),
          firstSeq: page.firstSeq,
          throughSeq: page.throughSeq,
          hasMore: page.hasMore,
        },
        still,
      );
    },
    [threadId, turnSeq, fetch, onSignedOut, reach],
  );
  useEffect(() => {
    let mounted = true;
    alive.current = () => mounted;
    void open(alive.current);
    return () => {
      mounted = false;
    };
  }, [open]);

  const loadEarlier = async (): Promise<void> => {
    if (loaded.kind !== 'ready' || loaded.loading) return;
    const { opened } = loaded;
    setLoaded({ kind: 'ready', opened, loading: true });
    const { firstSeq: beforeSeq, throughSeq } = opened;
    const earlier = await readHistory({ threadId, beforeSeq, throughSeq }, fetch);
    if (earlier.kind === 'failed') {
      if (earlier.failure === 'signed-out') return onSignedOut();
      return setLoaded({ kind: 'ready', opened, loading: false, error: failureText(earlier) });
    }
    setLoaded({ kind: 'ready', opened: prepended(opened, earlier.value), loading: false });
  };

  const opened = loaded.kind === 'ready' ? loaded.opened : undefined;
  const seeking = opened !== undefined && before(opened, turnSeq);
  // 接上之後那一條就收掉，按著它的「再試一次」的話焦點會掉。
  useEffect(() => {
    if (!seeking && focusLost()) back.current?.focus({ preventScroll: true });
  }, [seeking]);
  const title = opened === undefined ? '' : (opened.title ?? SEARCH_COPY.untitled);
  return (
    <section
      aria-label={`${SEARCH_COPY.readOnly}：${title}`}
      className="absolute inset-0 flex flex-col bg-background"
    >
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-2 py-2">
        <Button ref={back} type="button" variant="ghost" className="h-11 lg:h-9" onClick={onBack}>
          <ArrowLeft aria-hidden />
          {SEARCH_COPY.back}
        </Button>
        {opened !== undefined && (
          <>
            <h3 className="max-w-full min-w-0 truncate text-body font-medium" title={title}>
              {title}
            </h3>
            <span className="truncate text-tip text-muted-foreground">
              {ownerText(opened.owner)}
            </span>
            <Badge variant="secondary">{SEARCH_COPY.readOnly}</Badge>
            {opened.deleted && <Badge variant="destructive">{SEARCH_COPY.deleted}</Badge>}
          </>
        )}
      </header>
      {loaded.kind === 'loading' && (
        <p className="p-4 text-tip text-muted-foreground">{SEARCH_COPY.loadingHistory}</p>
      )}
      {loaded.kind === 'failed' && (
        <div className="flex flex-col items-start gap-2 p-4">
          <p role="alert" className="text-tip text-destructive">
            {loaded.text}
          </p>
          <Button
            type="button"
            variant="outline"
            className="h-11 lg:h-9"
            onClick={() => void once(() => open(alive.current))}
          >
            {SEARCH_COPY.retry}
          </Button>
        </div>
      )}
      {loaded.kind === 'ready' && seeking && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
          {loaded.error !== undefined && (
            <p role="alert" className="text-tip text-destructive">
              {SEARCH_COPY.notReached}
              {loaded.error}
            </p>
          )}
          <Button
            type="button"
            variant="outline"
            className="h-11 lg:h-9"
            disabled={loaded.loading}
            focusableWhenDisabled
            onClick={() => {
              setLoaded({ kind: 'ready', opened: loaded.opened, loading: true });
              void once(() => reach(loaded.opened, alive.current));
            }}
          >
            {loaded.loading ? SEARCH_COPY.loadingHistory : SEARCH_COPY.retry}
          </Button>
        </div>
      )}
      {loaded.kind === 'ready' && (
        <Transcript
          state={loaded.opened.state}
          isFresh={never}
          reveal={turnEntryId(turnSeq)}
          // 還沒翻到那一題時，往前翻的只有上面那一顆。
          {...(!seeking && {
            earlier: {
              hasMore: loaded.opened.hasMore,
              loading: loaded.loading,
              ...(loaded.error !== undefined && { error: loaded.error }),
              onLoad: () => void once(loadEarlier),
            },
          })}
        />
      )}
    </section>
  );
}
