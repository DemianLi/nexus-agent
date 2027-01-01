/** 觀測分頁一輪的標頭：最新一輪的大標頭、更早的輪的一列，以及只有摘要與子代理那幾處的一行數字。 */

import { Badge } from '@/components/ui/badge';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { DotLoader } from '@/components/ui/dot-loader';
import { cn } from '@/lib/utils';
import { Chevron } from '@/shared/blocks/chevron';
import { RowTrigger } from '@/shared/blocks/row-trigger';
import { stoppedByTurnClock } from '@/shared/lib/stop-cause';
import { ENDING_LABEL } from '@/features/trace/view';
import type { TurnHead } from '@/features/trace/view';
import {
  TURN_END_LABEL,
  TURN_KIND_LABEL,
  clockText,
  durationText,
  failureCodeText,
} from '@/features/trace/trajectory-view';

/** 停在中斷點的那一輪，標頭的結束狀態寫它停在哪，不寫「完成」。「停在核准點」與成本分頁同一句。 */
export const TRACE_WAITING_LABEL: Readonly<Record<NonNullable<TurnHead['waiting']>, string>> = {
  approval: '停在核准點',
  question: '停在提問',
  'unknown-outcome': '停在上一次的結果不明',
};

/**
 * 一輪怎麼收的。停在中斷點寫它停在哪；失敗而且日誌帶了碼，寫「失敗（額度用盡）」，原碼放在 `title` 與 `data-failure-code`；
 * 沒帶碼（舊日誌）就只寫「失敗」，不補「原因不明」。
 */
function EndFact({ head }: { head: TurnHead }) {
  if (head.waiting !== undefined) {
    return <span data-testid="trace-head-waiting">{TRACE_WAITING_LABEL[head.waiting]}</span>;
  }
  if (head.end === undefined) return <span>進行中</span>;
  if (head.end === 'failed' && head.failureCode !== undefined) {
    return (
      <span
        data-testid="trace-head-failure"
        data-failure-code={head.failureCode}
        title={head.failureCode}
      >
        {TURN_END_LABEL.failed}（{failureCodeText(head.failureCode)}）
      </span>
    );
  }
  if (head.end === 'aborted' && stoppedByTurnClock(head.endCause)) {
    return <span>{ENDING_LABEL['timed-out']}</span>;
  }
  return <span>{TURN_END_LABEL[head.end]}</span>;
}

type EndTone = 'done' | 'waiting' | 'failed' | 'running' | 'neutral';

function endToneOf(head: TurnHead): EndTone {
  if (head.waiting !== undefined) return 'waiting';
  if (head.end === undefined) return 'running';
  if (head.end === 'completed') return 'done';
  if (head.end === 'failed') return 'failed';
  return 'neutral';
}

const END_TONE_DOT: Readonly<Partial<Record<EndTone, string>>> = {
  done: 'bg-status-done',
  waiting: 'bg-status-interrupted',
};

/**
 * 狀態膠囊：字一律是膠囊的前景色，色調畫在字前面的小圓點上：完成 `status-done`、停在中斷點（等核准或回答，#1468 Q14 的
 * 「需要你處理」）`status-interrupted`；進行中換成 `DotLoader`；失敗是 SG 的 `destructive` 膠囊；其餘收法沒有點，只靠字。
 * 圓點是非文字，門檻 3。不用 `default`：SG 把 `default` 膠囊畫成實心的墨色玻璃。
 */
function EndPill({ head }: { head: TurnHead }) {
  const tone = endToneOf(head);
  const dot = END_TONE_DOT[tone];
  return (
    <Badge
      variant={tone === 'failed' ? 'destructive' : 'secondary'}
      className="shrink-0"
      data-testid="trace-head-status"
      data-tone={tone}
    >
      {tone === 'running' && <DotLoader />}
      {dot !== undefined && (
        <span aria-hidden data-testid="trace-head-dot" className={`size-1.5 rounded-full ${dot}`} />
      )}
      <EndFact head={head} />
    </Badge>
  );
}

/**
 * 一輪的數字（呼叫、工具、重試），只用在只有摘要的輪與子代理；摺掉的部分仍算在計數裡，所以另外講。
 */
export function HeadFacts({ head, noEnd = false }: { head: TurnHead; noEnd?: boolean }) {
  return (
    <>
      <span>{clockText(head.time)}</span>
      {!noEnd && <span>耗時 {durationText(head.durationMs)}</span>}
      {!noEnd && <EndFact head={head} />}
      <span>{head.callCount} 次呼叫</span>
      <span>
        {head.toolCount} 個工具
        {head.toolErrors > 0 && `（${head.toolErrors} 個失敗）`}
      </span>
      {head.subagentCount > 0 && (
        <span data-testid="trace-subagent-count">{head.subagentCount} 個子代理</span>
      )}
      {head.retryCount > 0 && <span>重試 {head.retryCount} 次</span>}
    </>
  );
}

/** 拿不到開這一輪的那句話時的標題：種類加時刻，跟成本分頁同一種寫法。 */
export function turnTitle(head: TurnHead, prompt: string | undefined): string {
  return prompt ?? `${TURN_KIND_LABEL[head.kind]}\u3000${clockText(head.time)}`;
}

function Elided({ head }: { head: TurnHead }) {
  if (head.elidedCalls === undefined) return null;
  return (
    <p className="text-muted-foreground px-2 text-tip" data-testid="trace-elided">
      另摺掉 {head.elidedCalls} 次呼叫
      {head.elidedTools !== undefined && `、${head.elidedTools} 個工具`}
    </p>
  );
}

function Stat({ label, value, bad }: { label: string; value: string; bad?: boolean }) {
  return (
    <div data-testid="trace-stat" data-label={label}>
      <dt className="text-muted-foreground text-tip">{label}</dt>
      <dd className={cn('text-stat tabular-nums', bad ? 'text-destructive' : 'text-foreground')}>
        {/* 數字是主數字，單位（分、秒、次、ms）小一級（web-ui.md §5）。 */}
        {value.split(/(\d+)/).map((part, index) =>
          index % 2 === 1 ? (
            part
          ) : (
            <span key={index} className="text-ui">
              {part}
            </span>
          ),
        )}
      </dd>
    </div>
  );
}

/** 最新一輪：第幾輪與時刻、狀態膠囊、開這一輪的那句話（最多兩行）、三個主數字。`elapsedMs` 跟時間線用同一個終點。 */
export function TurnHeader({
  head,
  prompt,
  elapsedMs,
}: {
  head: TurnHead;
  prompt?: string | undefined;
  elapsedMs?: number | undefined;
}) {
  return (
    <header className="pt-1 pb-2" data-testid="trace-turn-head">
      <div className="flex min-w-0 items-center gap-2 px-2">
        <h2
          className="text-muted-foreground min-w-0 flex-1 text-tip font-normal outline-none"
          // 成本分頁的「看這一輪」把焦點交到這裡（`reveal`）；平常不在 Tab 順序裡。
          data-reveal-target=""
          tabIndex={-1}
        >
          第 {head.number} 輪<span className="ml-3 tabular-nums">{clockText(head.time)}</span>
        </h2>
        <EndPill head={head} />
      </div>
      <p
        className="text-foreground line-clamp-2 px-2 text-body font-medium break-words"
        data-testid="trace-turn-title"
      >
        {turnTitle(head, prompt)}
      </p>
      <dl className="grid grid-cols-3 gap-2 px-2 pt-2">
        <Stat label="耗時" value={durationText(elapsedMs)} />
        <Stat label="工具失敗" value={`${head.toolErrors} 次`} bad={head.toolErrors > 0} />
        <Stat label="重試" value={`${head.retryCount} 次`} />
      </dl>
      <Elided head={head} />
    </header>
  );
}

/** 更早的輪：收著一列，點開是同一個內容（沒有主數字）。沒有正常完成的，狀態膠囊的字收著就看得到。 */
export function TurnRow({
  head,
  title,
  open,
  onOpenChange,
}: {
  /** 沒有輪的資料的組（窗口之前、沒有軌跡投影）沒有。 */
  head: TurnHead | undefined;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // 停在等人的只會是最新那一組，這裡看收尾就夠。
  const plain = head === undefined || head.end === 'completed';
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <header data-testid={head === undefined ? undefined : 'trace-turn-head'}>
        <h3 className="font-normal">
          <RowTrigger fit="bare" className="flex-wrap py-1 text-ui" data-reveal-target="">
            {head !== undefined && (
              <span className="text-foreground shrink-0 font-medium">第 {head.number} 輪</span>
            )}
            <span
              className={cn(
                'text-muted-foreground group-hover/row-trigger:text-foreground min-w-24 flex-1 break-words',
                open ? 'line-clamp-2' : 'truncate',
              )}
              data-testid="trace-turn-title"
            >
              {title}
            </span>
            {!plain && <EndPill head={head} />}
            {head !== undefined && head.toolErrors > 0 && (
              <span className="text-destructive shrink-0 tabular-nums">失敗 {head.toolErrors}</span>
            )}
            {head !== undefined && (
              <span className="text-muted-foreground group-hover/row-trigger:text-foreground shrink-0 tabular-nums">
                {durationText(head.durationMs)}
              </span>
            )}
            <Chevron className="text-muted-foreground group-hover/row-trigger:text-foreground" />
          </RowTrigger>
        </h3>
      </header>
      {/* 觸發鈕的 `aria-controls` 指到這一塊；列與時間線在它後面，不包進來（換組時不重掛）。 */}
      <CollapsibleContent>{head !== undefined && <Elided head={head} />}</CollapsibleContent>
    </Collapsible>
  );
}
