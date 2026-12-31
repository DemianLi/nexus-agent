import type { LabelBackfillJob, LabelBackfillPreview } from '@nexus/wire';
import { useEffect, useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  BUILDING_POLL_MS,
  failureText,
  UNAVAILABLE_TEXT,
  type DateRange,
  type Fetch,
} from '@/features/conversation-search';
import { previewBackfill } from '@/features/topic-admin/api';
import {
  BACKFILL_COPY,
  cannotText,
  daysText,
  outcomeText,
  progressText,
  sendText,
  startLabel,
} from '@/features/topic-admin/copy';
import type { Backfill } from '@/features/topic-admin/use-backfill';
import { useSettled } from '@/features/topic-admin/use-settled';

/** 要補哪一段：跟旁邊的數字同一段日期、同一刻。 */
export interface BackfillWindow {
  readonly range: DateRange;
  /** 統計查的那一刻；之後才問的不算。 */
  readonly askedBefore: number;
}

/**
 * 補貼：沒有在做時，先寫要送幾次才給按；在做時寫做到第幾題、可以停。上一次的結果留著。
 *
 * @param formatDay - 一個時刻是哪一天，照 serve 的時區。
 */
export function BackfillPanel({
  backfill,
  window,
  formatDay,
  fetch,
  onSignedOut,
}: {
  readonly backfill: Backfill;
  readonly window: BackfillWindow;
  readonly formatDay: (at: number) => string;
  readonly fetch?: Fetch | undefined;
  readonly onSignedOut: () => void;
}) {
  const id = useId();
  const section = useRef<HTMLElement>(null);
  const { status, error, pending, command, reload } = backfill;
  // 旁邊的數字更新了，這裡也重問：別人可能剛開始一份。
  useEffect(reload, [reload, window.askedBefore]);
  const job = status?.job ?? undefined;
  const running = job?.state === 'running';
  // 「補貼」與「停止補貼」換到同一個地方：連按兩下不會開始又停、停了又開始。
  const settled = useSettled(running);
  // 按的那顆鈕換成另一顆了：焦點掉了才接到這一區。
  useEffect(() => {
    if (document.activeElement === document.body) section.current?.focus();
  }, [running]);
  if (status === undefined && error === '') return null;
  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-labelledby={id}
      className="flex min-w-0 flex-col items-start gap-2"
    >
      <h4 id={id} className="text-ui font-medium">
        {BACKFILL_COPY.heading}
      </h4>
      {job !== undefined && <Job job={job} enabled={status!.enabled} formatDay={formatDay} />}
      <p role="alert" className="text-tip text-destructive empty:hidden">
        {error}
      </p>
      {running ? (
        <Button
          type="button"
          variant="outline"
          className="h-11 lg:h-9"
          disabled={!settled || pending !== undefined}
          focusableWhenDisabled
          onClick={() => void command({ action: 'stop', id: job.id })}
        >
          {pending === 'stop' ? BACKFILL_COPY.stopping : BACKFILL_COPY.stop}
        </Button>
      ) : (
        status !== undefined && (
          <Offer
            key={JSON.stringify(window)}
            window={window}
            enabled={status.enabled}
            settled={settled}
            backfill={backfill}
            fetch={fetch}
            onSignedOut={onSignedOut}
          />
        )
      )}
    </section>
  );
}

function Job({
  job,
  enabled,
  formatDay,
}: {
  readonly job: LabelBackfillJob;
  readonly enabled: boolean;
  readonly formatDay: (at: number) => string;
}) {
  const { from, to, by, state } = job;
  // `to` 不含，前一毫秒才是最後一天；開始之後才問的不算，所以不晚於開始那天。
  const days = daysText(
    from === null ? undefined : formatDay(from),
    formatDay(to === null ? job.startedAt : Math.min(to - 1, job.startedAt)),
  );
  const outcome = outcomeText(job);
  const notes = [
    state === 'running' && !enabled && BACKFILL_COPY.paused,
    state === 'running' && enabled && job.waiting && BACKFILL_COPY.waiting,
    job.auditPending && BACKFILL_COPY.auditPending,
  ].filter((note) => note !== false);
  return (
    <div className="flex flex-col gap-1">
      {/* 進度每秒都變，不報讀；開始與結束由下面換掉的鈕與焦點講。 */}
      <p className="text-ui tabular-nums">{progressText(job)}</p>
      {outcome !== '' && <p className="text-tip text-muted-foreground tabular-nums">{outcome}</p>}
      <p className="text-tip text-muted-foreground">
        {days}，{by ?? BACKFILL_COPY.host} 開始
      </p>
      {notes.map((note) => (
        <p key={note} className="text-tip text-foreground">
          {note}
        </p>
      ))}
    </div>
  );
}

type Loaded =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly text: string }
  | { readonly kind: 'ready'; readonly preview: LabelBackfillPreview };

/** 要送幾次，與那顆鈕。 */
function Offer({
  window: { range, askedBefore },
  enabled,
  settled,
  backfill: { pending, command },
  fetch,
  onSignedOut,
}: {
  readonly window: BackfillWindow;
  readonly enabled: boolean;
  readonly settled: boolean;
  readonly backfill: Backfill;
  readonly fetch: Fetch | undefined;
  readonly onSignedOut: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });
  const { from, to } = range;
  useEffect(() => {
    let current = true;
    const dates = { ...(from !== undefined && { from }), ...(to !== undefined && { to }) };
    void (async () => {
      while (current) {
        const result = await previewBackfill(dates, askedBefore, fetch);
        if (!current) return;
        if (result.kind === 'failed') {
          if (result.failure === 'signed-out') return onSignedOut();
          return setLoaded({ kind: 'failed', text: failureText(result) });
        }
        const answer = result.value;
        if (answer.state === 'ready') return setLoaded({ kind: 'ready', preview: answer });
        if (answer.state === 'unavailable') {
          return setLoaded({ kind: 'failed', text: UNAVAILABLE_TEXT[answer.reason] });
        }
        await new Promise((resolve) => setTimeout(resolve, BUILDING_POLL_MS));
      }
    })();
    return () => {
      current = false;
    };
  }, [from, to, askedBefore, fetch, onSignedOut]);
  if (loaded.kind === 'loading') {
    return <p className="text-tip text-muted-foreground">{BACKFILL_COPY.loading}</p>;
  }
  if (loaded.kind === 'failed') {
    return (
      <p role="alert" className="text-tip text-destructive">
        {loaded.text}
      </p>
    );
  }
  const { preview } = loaded;
  const total = preview.unlabeled + preview.relabel;
  const cannot = cannotText(preview);
  return (
    <>
      <p className="text-tip text-muted-foreground">
        {total === 0 ? BACKFILL_COPY.nothing : sendText(preview)}
        {cannot}
      </p>
      {!enabled && <p className="text-tip text-foreground">{BACKFILL_COPY.disabled}</p>}
      {total > 0 && (
        <Button
          type="button"
          variant="outline"
          className="h-11 lg:h-9"
          disabled={!enabled || !settled || pending !== undefined}
          // 送出的那一下留住焦點；功能關著是真的停用，外觀才會變淡。
          focusableWhenDisabled={enabled}
          onClick={() => void command({ action: 'start', ...range, askedBefore, expected: total })}
        >
          {pending === 'start' ? BACKFILL_COPY.starting : startLabel(total)}
        </Button>
      )}
    </>
  );
}
