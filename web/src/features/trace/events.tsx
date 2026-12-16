/**
 * 觀測分頁的「事件」區（[#3946](https://github.com/DemianLi/nexus-agent/issues/3946)）：日誌裡的原始事件，按輪分段，**展開那一段才請求**
 * 它的 seq 範圍；一筆一列（時刻、類型 tag、一行摘要），展開依類型排（`events-view.ts`）。tag 兩種色調：模型讀到、寫出的對話內容是
 * `brand` 色的外框，harness 自己的事件是中性的填底。有權限時標題列右邊一顆「下載日誌」，沒權限不畫。
 */

import { Download } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';

import type { ThreadRawEvent, TrajectoryView } from '@nexus/wire';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { OutputBlock } from '@/components/ui/tool-steps';
import { Chevron } from '@/shared/blocks/chevron';
import { RowTrigger } from '@/shared/blocks/row-trigger';
import { MarkdownText } from '@/shared/markdown/text';
import { saveLogFile } from '@/features/trace/events-source';
import type { ThreadEventsSource } from '@/features/trace/events-source';
import { eventParts, eventSegments, eventSummary, eventTone } from '@/features/trace/events-view';
import type { EventPart, EventSegment } from '@/features/trace/events-view';
import { TURN_KIND_LABEL, clockText } from '@/features/trace/trajectory-view';

export const EVENTS_HEADING = '事件';
export const EVENTS_EARLIER_LABEL = '更早';
export const EVENTS_WHOLE_LABEL = '全部';
export const EVENTS_MORE_LABEL = '載入更多';
export const EVENTS_LOADING_TEXT = '載入中…';
export const EVENTS_EMPTY_TEXT = '沒有事件';
export const EVENTS_FAILED_TEXT = '載入失敗';
export const EVENTS_RETRY_LABEL = '重試';
export const LOG_DOWNLOAD_LABEL = '下載日誌';
export const LOG_DOWNLOAD_FAILED_TEXT = '下載失敗';

function FieldRows({ rows }: { rows: readonly (readonly [string, string])[] }) {
  return (
    <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 text-tip">
      {rows.map(([key, value]) => (
        <div key={key} className="contents">
          <dt className="text-muted-foreground font-mono">{key}</dt>
          <dd className="font-mono break-all whitespace-pre-wrap">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Part({ part }: { part: EventPart }) {
  switch (part.kind) {
    case 'markdown':
      return <MarkdownText text={part.text} headingBase={2} />;
    case 'code':
      return (
        <OutputBlock
          label={part.label}
          text={part.text}
          {...(part.tone === undefined ? {} : { tone: part.tone })}
        />
      );
    case 'table':
      return (
        <table className="text-tip">
          <tbody>
            {part.rows.map(([label, value]) => (
              <tr key={label}>
                <th scope="row" className="text-muted-foreground pr-4 text-left font-normal">
                  {label}
                </th>
                <td className="text-right tabular-nums">{value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      );
    case 'fields':
      return <FieldRows rows={part.rows} />;
  }
}

function EventRow({ event }: { event: ThreadRawEvent }) {
  const summary = eventSummary(event);
  const tone = eventTone(event.type);
  return (
    <li data-testid="trace-event" data-seq={event.seq} data-type={event.type}>
      <Collapsible>
        <RowTrigger fit="bare" className="text-ui">
          <span className="text-muted-foreground shrink-0 text-tip tabular-nums">
            {clockText(event.time)}
          </span>
          <Badge
            variant={tone === 'conversation' ? 'outline' : 'secondary'}
            className={tone === 'conversation' ? 'border-brand/40 text-brand' : undefined}
            data-tone={tone}
          >
            {event.type}
          </Badge>
          <span className="min-w-0 flex-1 truncate">{summary}</span>
          <Chevron className="text-muted-foreground group-hover/row-trigger:text-foreground ml-auto" />
        </RowTrigger>
        <CollapsibleContent className="overflow-hidden">
          <div className="flex flex-col gap-2 pt-1 pb-2 pl-2" data-testid="trace-event-detail">
            {eventParts(event).map((part, at) => (
              <Part key={at} part={part} />
            ))}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

type SegmentLoad =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'loading' | 'failed';
      readonly events: readonly ThreadRawEvent[];
      /** 這一次請求從哪一筆讀起；失敗時重試從這裡接。 */
      readonly from: number;
    }
  | {
      readonly kind: 'ready';
      readonly events: readonly ThreadRawEvent[];
      /** 這一段還沒讀到的下一筆；`null` 是讀完了。 */
      readonly next: number | null;
    };

function Segment({ segment, source }: { segment: EventSegment; source: ThreadEventsSource }) {
  const [load, setLoad] = useState<SegmentLoad>({ kind: 'idle' });
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  // 一段同時只有一個請求：重試、載入更多只在沒在讀的時候畫；卸載時中止，之後的 setState 沒有作用。
  const fetchFrom = useCallback(
    async (from: number, before: readonly ThreadRawEvent[]) => {
      const abort = new AbortController();
      controller.current = abort;
      setLoad({ kind: 'loading', events: before, from });
      try {
        const outcome = await source.page(from, abort.signal);
        if (outcome.kind !== 'ok') {
          setLoad({ kind: 'failed', events: before, from });
          return;
        }
        const inside = outcome.result.events.filter(
          (event) => segment.to === undefined || event.seq < segment.to,
        );
        const crossed = inside.length < outcome.result.events.length;
        const next = outcome.result.next;
        setLoad({
          kind: 'ready',
          events: [...before, ...inside],
          next:
            crossed || next === null || (segment.to !== undefined && next >= segment.to)
              ? null
              : next,
        });
      } catch {
        setLoad({ kind: 'failed', events: before, from });
      }
    },
    [source, segment.to],
  );
  const onOpenChange = () => {
    if (load.kind === 'idle') void fetchFrom(segment.from, []);
  };
  const more =
    load.kind === 'ready' && load.next !== null
      ? { from: load.next, events: load.events }
      : undefined;
  const title =
    segment.whole === true
      ? EVENTS_WHOLE_LABEL
      : segment.number === undefined
        ? EVENTS_EARLIER_LABEL
        : `第 ${segment.number} 輪`;
  return (
    <li data-testid="trace-event-segment" data-from={segment.from}>
      <Collapsible onOpenChange={onOpenChange}>
        <RowTrigger fit="bare" className="text-ui">
          <span className="min-w-0 truncate font-medium">{title}</span>
          {segment.kind !== undefined && (
            <span className="text-muted-foreground shrink-0 text-tip">
              {TURN_KIND_LABEL[segment.kind]}
            </span>
          )}
          {segment.time !== undefined && (
            <span className="text-muted-foreground shrink-0 text-tip tabular-nums">
              {clockText(segment.time)}
            </span>
          )}
          <Chevron className="text-muted-foreground group-hover/row-trigger:text-foreground ml-auto" />
        </RowTrigger>
        <CollapsibleContent className="overflow-hidden">
          <div className="pb-2 pl-2">
            {load.kind !== 'idle' && load.events.length > 0 && (
              <ol role="list" className="flex flex-col">
                {load.events.map((event) => (
                  <EventRow key={event.seq} event={event} />
                ))}
              </ol>
            )}
            {load.kind === 'ready' && load.events.length === 0 && (
              <p className="text-muted-foreground px-2 py-1 text-tip">{EVENTS_EMPTY_TEXT}</p>
            )}
            {load.kind === 'loading' && (
              <p className="text-muted-foreground px-2 py-1 text-tip">{EVENTS_LOADING_TEXT}</p>
            )}
            {load.kind === 'failed' && (
              <p className="text-destructive flex items-center gap-2 px-2 py-1 text-tip">
                {EVENTS_FAILED_TEXT}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 lg:min-h-9"
                  onClick={() => void fetchFrom(load.from, load.events)}
                >
                  {EVENTS_RETRY_LABEL}
                </Button>
              </p>
            )}
            {more !== undefined && (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 w-full text-ui lg:min-h-9"
                data-testid="trace-events-more"
                onClick={() => void fetchFrom(more.from, more.events)}
              >
                {EVENTS_MORE_LABEL}
              </Button>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function LogDownload({ source }: { source: ThreadEventsSource }) {
  const [allowed, setAllowed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void source.logAccess(abort.signal).then((ok) => {
      if (!abort.signal.aborted) setAllowed(ok);
    });
    return () => abort.abort();
  }, [source]);
  if (!allowed) return null;
  const onClick = async () => {
    setBusy(true);
    try {
      saveLogFile(await source.downloadLog());
    } catch {
      // 失敗走 toast：標題列沒有地方畫狀態，同 `features/deliverable/download-button.tsx`。
      toast.error(LOG_DOWNLOAD_FAILED_TEXT);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="ml-auto min-h-11 lg:min-h-9"
      data-testid="trace-log-download"
      disabled={busy}
      onClick={() => void onClick()}
    >
      <Download aria-hidden className="size-4" />
      {LOG_DOWNLOAD_LABEL}
    </Button>
  );
}

export function EventsSection({
  view,
  source,
}: {
  /** 沒有軌跡投影時不分輪，整份日誌一段。 */
  view: TrajectoryView | undefined;
  source: ThreadEventsSource;
}) {
  const segments = eventSegments(view);
  const heading = useId();
  return (
    <section aria-labelledby={heading} className="mt-4" data-testid="trace-events">
      <div className="flex items-center gap-2 px-2">
        <h2 id={heading} className="text-ui font-medium">
          {EVENTS_HEADING}
        </h2>
        <LogDownload source={source} />
      </div>
      <ol role="list" className="mt-1 flex flex-col">
        {segments.map((segment) => (
          <Segment key={segment.key} segment={segment} source={source} />
        ))}
      </ol>
    </section>
  );
}
