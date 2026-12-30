/**
 * 觀測分頁的「一組」與「更早的摘要」：一輪的標頭加它的列（`TurnGroup`），以及窗口外那些輪只有計數的摺疊區（`Digests`）。
 * 列數有上限：每組只畫最新的 {@link ROW_PAGE} 列、摘要一次畫 {@link DIGEST_PAGE} 列，更早的按鈕再展開。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { Chevron } from '@/shared/blocks/chevron';
import { RowTrigger } from '@/shared/blocks/row-trigger';
import { PullControl, TRACE_PULL_SUMMARY_ONLY_TEXT } from '@/features/trace/pull-control';
import { TraceRowView } from '@/features/trace/row';

import { HeadFacts, TurnHeader, TurnRow, turnTitle } from '@/features/trace/turn-head';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { loadsThrough } from '@/features/trace/view';
import type { TraceDigest, TraceRow, TraceTurn } from '@/features/trace/view';
import type { PullStatus } from '@/features/trace/trajectory-pull';
import { TURN_KIND_LABEL } from '@/features/trace/trajectory-view';
import { flashRow } from '@/features/trace/row-flash';
import { TurnTimeline, useServerNow } from '@/features/trace/timeline-view';
import { timelineAxis } from '@/features/trace/timeline';
import type { TimelineSpan } from '@/features/trace/timeline';

/** 窗口外的輪摘要一次畫幾列。 */
export const DIGEST_PAGE = 20;
/** 一組裡一次畫幾列（最新的）；單輪可以很長（目標自己排的輪、一輪幾百次呼叫），列數不設限畫面會凍住。 */
export const ROW_PAGE = 200;

export const TRACE_MORE_DIGESTS_LABEL = '顯示更早的摘要';
export const TRACE_MORE_ROWS_LABEL = '顯示更早的列';
export const TRACE_OLDER_TITLE = '更早';
/** 沒有輪的資料、也沒有開頭那句話的組，收著時的標題。 */
export const TRACE_UNTITLED_TURN_LABEL = '更早的內容';

/** 主對話那一組：子代理的輪也是 `section[data-seq]`，而且 `seq` 是它自己日誌上的位置，會跟主對話撞號。 */
export const mainTurnSelector = (seq: number) =>
  `section[data-testid="trace-turn"][data-seq="${seq}"]`;

export function TurnGroup({
  turn,
  latest,
  open,
  firstOlder = false,
  prompt,
  onToggle,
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
  /** 最新一組：展開、有大標頭。其他組收成一列，`open` 才畫內容。 */
  latest: boolean;
  open: boolean;
  /** 最新一組之後的第一組，上面放「更早」的標題。 */
  firstOlder?: boolean;
  /** 開這一輪的那句話；當了標題就不再列成一步。 */
  prompt?: { readonly key: string; readonly text: string } | undefined;
  onToggle: (key: string, open: boolean) => void;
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
  const head = turn.head;
  const title = head === undefined ? '' : `第 ${head.number} 輪`;
  const [shown, setShown] = useState(ROW_PAGE);
  // 更早的沒有輪的組：收著時拿開頭那一列當標題，打開後那一列就不重複。
  const lead = turn.rows[0];
  const leadTitle =
    head === undefined &&
    !latest &&
    (lead?.kind === 'input' || lead?.kind === 'notice' || lead?.kind === 'agent-message') &&
    lead.summary !== ''
      ? lead
      : undefined;
  const titledKey = head === undefined ? leadTitle?.key : prompt?.key;
  const all =
    titledKey === undefined ? turn.rows : turn.rows.filter((row) => row.key !== titledKey);
  const hiddenRows = Math.max(0, all.length - shown);
  const rows = hiddenRows === 0 ? all : all.slice(hiddenRows);
  const rowsRef = useRef(all);
  rowsRef.current = all;
  const list = useRef<HTMLOListElement>(null);
  const [goal, setGoal] = useState<{ readonly key: string } | undefined>(undefined);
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
    setGoal({ key });
  }, []);
  useEffect(() => {
    if (goal === undefined) return;
    const item = [...(list.current?.children ?? [])].find(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && child.dataset['rowKey'] === goal.key,
    );
    if (item !== undefined) flashRow(item);
  }, [goal]);
  const timeline =
    turn.timeline !== undefined && turn.timeline.length > 0 && head !== undefined
      ? turn.timeline
      : undefined;
  const running = head !== undefined && (head.end === undefined || head.waiting !== undefined);
  const now = useServerNow(running);
  // 進行中：跟時間線同一個終點（沒有 server 時鐘的樣本就停在已知的最後一刻，兩邊一樣）。
  const elapsedMs =
    head === undefined || !running
      ? head?.durationMs
      : now === undefined && timeline === undefined
        ? undefined
        : timelineAxis(timeline ?? [], { time: head.time, running }, now).end - head.time;
  const expanded = latest || open;
  return (
    <section
      className="mb-2"
      data-testid="trace-turn"
      data-turn-key={turn.key}
      data-latest={latest ? '' : undefined}
      data-legacy={turn.legacy ? '' : undefined}
      data-seq={turn.seq}
      data-revealed={revealed ? '' : undefined}
    >
      {firstOlder && (
        <h2 className="text-muted-foreground px-2 pt-2 pb-1 text-tip font-medium">
          {TRACE_OLDER_TITLE}
        </h2>
      )}
      {latest ? (
        head !== undefined && <TurnHeader head={head} prompt={prompt?.text} elapsedMs={elapsedMs} />
      ) : (
        <TurnRow
          head={head}
          title={
            head === undefined
              ? (leadTitle?.summary ?? TRACE_UNTITLED_TURN_LABEL)
              : turnTitle(head, prompt?.text)
          }
          open={open}
          onOpenChange={(next) => onToggle(turn.key, next)}
        />
      )}
      {expanded && timeline !== undefined && head !== undefined && (
        <TurnTimeline
          spans={timeline}
          number={head.number}
          time={head.time}
          endTime={head.endTime}
          running={running}
          now={now}
          lowerBound={(head.elidedCalls ?? 0) > 0}
          onSpan={onSpan}
        />
      )}
      {expanded && turn.summaryOnly === true && (
        <p className="text-muted-foreground px-2 text-tip" data-testid="trace-summary-only">
          {TRACE_PULL_SUMMARY_ONLY_TEXT}
        </p>
      )}
      {expanded &&
        turn.summaryOnly === true &&
        turn.seq !== undefined &&
        pullStatus !== undefined &&
        onPull !== undefined && (
          <PullControl
            status={pullStatus}
            onPull={() => onPull(turn.seq!)}
            onArm={(button) => onArm?.(turn.seq!, button)}
          />
        )}
      {expanded && hiddenRows > 0 && (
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
      {expanded && (
        <ol
          ref={list}
          role="list"
          aria-label={`${title}的過程，共 ${all.length} 列`.trimStart()}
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
      )}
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
  const visible = digests.slice(hidden).reverse();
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
        {hidden > 0 && (
          <Button
            type="button"
            variant="ghost"
            className="mt-1 min-h-11 w-full text-ui lg:min-h-9"
            data-testid="trace-more-digests"
            onClick={() => setShown((count) => count + DIGEST_PAGE)}
          >
            {TRACE_MORE_DIGESTS_LABEL}（還有 {hidden} 輪）
          </Button>
        )}
        {omitted > 0 && (
          <p className="text-muted-foreground px-2 pt-1 text-tip" data-testid="trace-omitted">
            再更早的 {omitted} 輪連摘要都沒留下。
          </p>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
