/**
 * 觀測分頁的「一組」與「更早的摘要」：一輪的標頭加它的列（`TurnGroup`），以及窗口外那些輪只有計數的摺疊區（`Digests`）。
 * 列數有上限：每組只畫最新的 {@link ROW_PAGE} 列、摘要一次畫 {@link DIGEST_PAGE} 列，更早的按鈕再展開。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { Chevron } from '@/shared/blocks/chevron';
import { RowTrigger } from '@/shared/blocks/row-trigger';
import { PullControl, TRACE_PULL_SUMMARY_ONLY_TEXT } from '@/features/trace/pull-control';
import { TraceRowView } from '@/features/trace/row';

import { HeadFacts, TurnHeader } from '@/features/trace/turn-head';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { loadsThrough } from '@/features/trace/view';
import type { TraceDigest, TraceRow, TraceTurn } from '@/features/trace/view';
import type { PullStatus } from '@/features/trace/trajectory-pull';
import { TURN_KIND_LABEL } from '@/features/trace/trajectory-view';
import { flashRow } from '@/features/trace/row-flash';
import { TurnTimeline } from '@/features/trace/timeline-view';
import type { TimelineSpan } from '@/features/trace/timeline';

export const TRACE_TIMELINE_LABEL = '執行時間線';

/** 時間線預設展開的寬度：375 寬收起、768 以上展開。量的是視窗，拿不到媒體查詢（測試環境）就展開。 */
const TIMELINE_OPEN_QUERY = '(min-width: 768px)';

function timelineOpenByDefault(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia(TIMELINE_OPEN_QUERY).matches;
}

/** 窗口外的輪摘要一次畫幾列。 */
export const DIGEST_PAGE = 20;
/** 一組裡一次畫幾列（最新的）；單輪可以很長（目標自己排的輪、一輪幾百次呼叫），列數不設限畫面會凍住。 */
export const ROW_PAGE = 200;

export const TRACE_MORE_DIGESTS_LABEL = '顯示更早的摘要';
export const TRACE_MORE_ROWS_LABEL = '顯示更早的列';

/** 主對話那一組：子代理的輪也是 `section[data-seq]`，而且 `seq` 是它自己日誌上的位置，會跟主對話撞號。 */
export const mainTurnSelector = (seq: number) =>
  `section[data-testid="trace-turn"][data-seq="${seq}"]`;

export function TurnGroup({
  turn,
  names,
  missing,
  revealed,
  onLocate,
  canLoadThrough = false,
  pullStatus,
  onPull,
  onArm,
}: {
  turn: TraceTurn;
  names: ReadonlyMap<string, string>;
  missing: string | undefined;
  /** 剛被成本分頁指到的那一組：畫一圈標示。 */
  revealed: boolean;
  onLocate: (row: TraceRow) => void;
  /** 面板拿得到 `loadThrough`：內文沒載入的呼叫也畫定位鈕，按下去先載到這一輪。 */
  canLoadThrough?: boolean;
  /** 只有摘要的組才有：載入細節的進度（沒給就不畫載入鈕）。 */
  pullStatus?: PullStatus | undefined;
  onPull?: ((seq: number) => void) | undefined;
  /** 載入鈕被聚焦（焦點交接，`shared/lib/use-focus-handoff.ts`）。 */
  onArm?: ((seq: number, button: HTMLElement) => void) | undefined;
}) {
  const title = turn.head === undefined ? '' : `第 ${turn.head.number} 輪`;
  const [shown, setShown] = useState(ROW_PAGE);
  const hiddenRows = Math.max(0, turn.rows.length - shown);
  const rows = hiddenRows === 0 ? turn.rows : turn.rows.slice(hiddenRows);
  const [timelineOpen, setTimelineOpen] = useState(timelineOpenByDefault);
  // 點時間線的一段：先展開到那一列那一頁，畫出來之後才找元素、捲過去、亮一下（同「看這一輪」的兩段）。
  // 列每一格串流都換，按下去那一刻才查，`onSpan` 的參照才穩，時間線的 `memo` 擋得住。
  const rowsRef = useRef(turn.rows);
  rowsRef.current = turn.rows;
  const list = useRef<HTMLOListElement>(null);
  const [goal, setGoal] = useState<{ readonly key: string; readonly nonce: number } | undefined>(
    undefined,
  );
  const onSpan = useCallback((span: TimelineSpan) => {
    const all = rowsRef.current;
    let key = span.rowKey;
    let at = all.findIndex((row) => row.key === key);
    if (at < 0 && span.fallbackRowKey !== undefined) {
      key = span.fallbackRowKey;
      at = all.findIndex((row) => row.key === key);
    }
    if (at < 0) return;
    setShown((count) => Math.max(count, all.length - at));
    setGoal((previous) => ({ key, nonce: (previous?.nonce ?? 0) + 1 }));
  }, []);
  useEffect(() => {
    if (goal === undefined) return;
    const item = [...(list.current?.children ?? [])].find(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && child.dataset['rowKey'] === goal.key,
    );
    if (item !== undefined) flashRow(item);
  }, [goal]);
  const head = turn.head;
  const timeline =
    turn.timeline !== undefined && turn.timeline.length > 0 && head !== undefined
      ? turn.timeline
      : undefined;
  return (
    <section
      className="border-border mb-4 border-l pl-1"
      data-testid="trace-turn"
      data-legacy={turn.legacy ? '' : undefined}
      data-seq={turn.seq}
      data-revealed={revealed ? '' : undefined}
    >
      {turn.head !== undefined && <TurnHeader head={turn.head} />}
      {timeline !== undefined && head !== undefined && (
        <Collapsible open={timelineOpen} onOpenChange={setTimelineOpen}>
          <RowTrigger fit="bare" className="text-ui" data-testid="trace-timeline-toggle">
            <span className="text-muted-foreground group-hover/row-trigger:text-foreground">
              {TRACE_TIMELINE_LABEL}
            </span>
            <Chevron className="text-muted-foreground group-hover/row-trigger:text-foreground ml-auto" />
          </RowTrigger>
          <CollapsibleContent className="overflow-hidden">
            <TurnTimeline
              spans={timeline}
              number={head.number}
              time={head.time}
              endTime={head.endTime}
              running={head.end === undefined || head.waiting !== undefined}
              onSpan={onSpan}
            />
          </CollapsibleContent>
        </Collapsible>
      )}
      {turn.summaryOnly === true && (
        <p className="text-muted-foreground px-2 text-tip" data-testid="trace-summary-only">
          {TRACE_PULL_SUMMARY_ONLY_TEXT}
        </p>
      )}
      {turn.summaryOnly === true &&
        turn.seq !== undefined &&
        pullStatus !== undefined &&
        onPull !== undefined && (
          <PullControl
            status={pullStatus}
            onPull={() => onPull(turn.seq!)}
            onArm={(button) => onArm?.(turn.seq!, button)}
          />
        )}
      {hiddenRows > 0 && (
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 w-full text-ui lg:min-h-9"
          data-testid="trace-more-rows"
          onClick={() => setShown((count) => count + ROW_PAGE)}
        >
          {TRACE_MORE_ROWS_LABEL}（還有 {hiddenRows} 列）
        </Button>
      )}
      <ol
        ref={list}
        role="list"
        aria-label={`${title}的過程，共 ${turn.rows.length} 列`.trimStart()}
        className="flex flex-col gap-0.5"
      >
        {rows.map((row) => (
          <TraceRowView
            key={row.key}
            row={row}
            names={names}
            missing={missing === row.key}
            loadable={canLoadThrough && turn.seq !== undefined && loadsThrough(row)}
            onLocate={onLocate}
          />
        ))}
      </ol>
    </section>
  );
}

/** 窗口外那些輪：只有計數，沒有內文、沒有定位鈕。 */
export function Digests({
  digests,
  omitted,
  reveal,
  revealedSeq,
  onRevealed,
  statusOf: pullStatusOf,
  onPull,
  onArm,
}: {
  digests: readonly TraceDigest[];
  omitted: number;
  /** 載入某一輪細節的進度與動作（沒給就不畫載入鈕）。 */
  statusOf?: ((seq: number) => PullStatus) | undefined;
  onPull?: ((seq: number) => void) | undefined;
  /** 載入鈕被聚焦（焦點交接，`shared/lib/use-focus-handoff.ts`）。 */
  onArm?: ((seq: number, button: HTMLElement) => void) | undefined;
  /** 要顯示的是這裡面的某一輪：展開區塊、展開到那一輪那一頁，再捲過去。 */
  reveal: { readonly seq: number; readonly nonce: number } | undefined;
  revealedSeq: number | undefined;
  onRevealed: (nonce: number) => void;
}) {
  const [shown, setShown] = useState(DIGEST_PAGE);
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState<number | undefined>(undefined);
  const list = useRef<HTMLOListElement>(null);
  const hidden = Math.max(0, digests.length - shown);
  const visible = digests.slice(hidden);
  // 第一段：決定要展開到哪（只動狀態）。第二段在這些狀態落地、列畫出來之後才找元素。
  useEffect(() => {
    if (reveal === undefined) return;
    const at = digests.findIndex((digest) => digest.seq === reveal.seq);
    if (at === -1) return;
    setOpen(true);
    setShown((count) => Math.max(count, digests.length - at));
    setReady(reveal.nonce);
  }, [reveal, digests]);
  useEffect(() => {
    if (reveal === undefined || ready !== reveal.nonce) return;
    const target = list.current?.querySelector<HTMLElement>(
      `li[data-testid="trace-digest"][data-seq="${reveal.seq}"]`,
    );
    if (target === null || target === undefined) return;
    target.scrollIntoView({ block: 'center' });
    target.focus({ preventScroll: true });
    onRevealed(reveal.nonce);
  }, [reveal, ready, shown, open, onRevealed]);
  return (
    <Collapsible className="mb-4" data-testid="trace-digests" open={open} onOpenChange={setOpen}>
      <RowTrigger fit="bare" className="text-ui">
        <span className="text-muted-foreground group-hover/row-trigger:text-foreground">
          更早的 {digests.length + omitted} 輪（只有摘要）
        </span>
        <Chevron className="text-muted-foreground group-hover/row-trigger:text-foreground ml-auto" />
      </RowTrigger>
      <CollapsibleContent className="overflow-hidden">
        {omitted > 0 && (
          <p className="text-muted-foreground px-2 pb-1 text-tip" data-testid="trace-omitted">
            再更早的 {omitted} 輪連摘要都沒留下。
          </p>
        )}
        {hidden > 0 && (
          <Button
            type="button"
            variant="ghost"
            className="mb-1 min-h-11 w-full text-ui lg:min-h-9"
            data-testid="trace-more-digests"
            onClick={() => setShown((count) => count + DIGEST_PAGE)}
          >
            {TRACE_MORE_DIGESTS_LABEL}（還有 {hidden} 輪）
          </Button>
        )}
        <ol
          ref={list}
          role="list"
          className="flex flex-col gap-1 px-2 text-tip"
          aria-label="更早的輪的摘要"
        >
          {visible.map((digest) => (
            <li
              key={digest.key}
              data-testid="trace-digest"
              data-number={digest.number}
              data-seq={digest.seq}
              data-revealed={revealedSeq === digest.seq ? '' : undefined}
              tabIndex={-1}
            >
              <p className="text-foreground">
                第 {digest.number} 輪
                <span className="text-muted-foreground ml-2">{TURN_KIND_LABEL[digest.kind]}</span>
              </p>
              <p className="text-muted-foreground flex flex-wrap gap-x-2">
                <HeadFacts head={digest} />
              </p>
              {pullStatusOf !== undefined && onPull !== undefined && (
                <PullControl
                  status={pullStatusOf(digest.seq)}
                  onPull={() => onPull(digest.seq)}
                  onArm={(button) => onArm?.(digest.seq, button)}
                />
              )}
            </li>
          ))}
        </ol>
      </CollapsibleContent>
    </Collapsible>
  );
}
