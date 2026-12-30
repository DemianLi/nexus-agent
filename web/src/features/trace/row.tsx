/**
 * 觀測分頁的一列（`TraceRowView`）：照列的種類畫內容。能點開的列把「在對話中查看」放在展開區，不能點開的列放在右邊。細節是展開的——思考與壓縮本身就是一列可展開的
 * 元件，工具列展開時才掛 `ToolCard`（收著的列不付它的錢）。
 */

import {
  Bell,
  Bot,
  CircleHelp,
  Info,
  LocateFixed,
  MessageSquareText,
  OctagonAlert,
  Repeat,
  ShieldCheck,
  User,
  Wrench,
} from 'lucide-react';
import type { CompactionEntry, ToolEntry } from '@nexus/wire';
import { memo, useState } from 'react';
import type { ReactNode } from 'react';

import { CompactionRow } from '@/shared/blocks/compaction-row';
import { compactionSummary } from '@/shared/blocks/compaction-view';
import { MarkdownText } from '@/shared/markdown/text';
import { PlanToolCard, PLAN_OUTCOME_LABEL } from '@/features/plan';
import { EXIT_PLAN_MODE } from '@/shared/connection/plan-document';
import { Reasoning } from '@/components/ui/reasoning';
import { CallRow } from '@/features/trace/call';
import { ExpandableLine, SnapshotBlock, StaticLine } from '@/features/trace/lines';
import { SUBAGENT_CALLS_TITLE, SubagentCalls } from '@/features/trace/subagent';
import { ToolCard, TOOL_STATUS_LABEL, abortedToolLabel } from '@/features/tool';
import { Button } from '@/components/ui/button';
import { mentionDisplayText } from '@/shared/lib/session-mention';
import { reasoningRunning } from '@/shared/blocks/reasoning-view';
import { ENDING_LABEL, TRACE_TARGET_MISSING_TEXT, sameRow } from '@/features/trace/view';
import type { TraceRow } from '@/features/trace/view';
import {
  SIGNAL_LABEL,
  toolCodeText,
  clockText,
  durationText,
} from '@/features/trace/trajectory-view';

export const TRACE_LOCATE_LABEL = '在對話中查看';

function ToolDetail({
  row,
  names,
}: {
  row: Extract<TraceRow, { kind: 'tool' }>;
  names: ReadonlyMap<string, string>;
}) {
  const { entry } = row;
  // 交出計劃的那一顆在對話區畫成計劃卡（`Entry`），這裡同樣。
  if (entry.name === EXIT_PLAN_MODE) return <PlanToolCard entry={entry} />;
  return (
    <ToolCard
      entry={entry}
      defaultOpen
      subagentNames={names}
      {...(row.answer === undefined ? {} : { answer: row.answer })}
    />
  );
}

function interruptedOf(entry: ToolEntry): string | undefined {
  return entry.status === 'failed' ? abortedToolLabel(entry.name, entry.errorCode) : undefined;
}

function toolMeta(row: Extract<TraceRow, { kind: 'tool' }>) {
  const { entry, outcome } = row;
  const codeText = entry.errorCode === undefined ? undefined : toolCodeText(entry.errorCode);
  const interrupted = interruptedOf(entry);
  return (
    <>
      <span
        className={
          entry.status === 'failed' && interrupted === undefined ? 'text-destructive' : undefined
        }
      >
        {interrupted ?? TOOL_STATUS_LABEL[entry.status]}
      </span>
      {entry.errorCode !== undefined && (
        <code className="font-mono" data-testid="trace-error-code">
          {entry.errorCode}
        </code>
      )}
      {codeText !== undefined && <span data-testid="trace-code-text">{codeText}</span>}
      {outcome !== undefined && (
        <span className="bg-muted rounded-4xl px-2 py-0.5" data-testid="trace-plan-outcome">
          {PLAN_OUTCOME_LABEL[outcome]}
        </span>
      )}
    </>
  );
}

/** 工具列的時刻與耗時：收進展開區。 */
function toolTime(row: Extract<TraceRow, { kind: 'tool' }>) {
  if (row.time === undefined) return undefined;
  return (
    <span data-testid="trace-time">
      {clockText(row.time)}
      {row.durationMs !== undefined && ` · ${durationText(row.durationMs)}`}
    </span>
  );
}

/** 這一列能不能點開：能的話「在對話中查看」放在展開區。沒有摘要的壓縮列是一行不能點的字。 */
function expandable(row: TraceRow): boolean {
  switch (row.kind) {
    case 'input':
    case 'agent-message':
    case 'thinking':
    case 'reply':
    case 'tool':
    case 'call':
      return true;
    case 'compaction':
      return compactionSummary(row.entry) !== undefined;
    default:
      return false;
  }
}

/** 壓縮列是跟對話共用的元件、不收 `children`：定位鈕跟著它那顆觸發鈕的開合畫在下面。 */
function TraceCompaction({ entry, locate }: { entry: CompactionEntry; locate: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div
      onClick={(event) => {
        const trigger = (event.target as Element).closest('button[aria-expanded]');
        if (trigger?.parentElement?.dataset['testid'] === 'compaction-row') setOpen((was) => !was);
      }}
    >
      <CompactionRow entry={entry} />
      {open && locate}
    </div>
  );
}

/** 一列的內容。`locate` 是展開區最後那顆「在對話中查看」，不能點開的列沒有。 */
function RowBody({
  row,
  names,
  locate,
}: {
  row: TraceRow;
  names: ReadonlyMap<string, string>;
  locate: ReactNode;
}) {
  switch (row.kind) {
    case 'input':
      return (
        <ExpandableLine line={{ icon: User, label: '輸入', summary: row.summary }}>
          <p className="whitespace-pre-wrap">{mentionDisplayText(row.entry.text)}</p>
          {locate}
        </ExpandableLine>
      );
    case 'notice':
      return <StaticLine icon={Bell} label="通知" summary={row.summary} />;
    case 'agent-message':
      return (
        <ExpandableLine line={{ icon: Bot, label: row.caption, summary: row.summary }}>
          <p className="whitespace-pre-wrap">{row.entry.text}</p>
          {locate}
        </ExpandableLine>
      );
    case 'thinking':
      // 同對話的 `ReasoningRow`，但展開區還要放定位鈕，所以直接用 `Reasoning`。
      return (
        <div data-testid="reasoning-row">
          <Reasoning thinking={reasoningRunning(row.entry)}>
            <div className="whitespace-normal">
              <MarkdownText
                text={row.text}
                headingBase={1}
                streaming={reasoningRunning(row.entry)}
              />
            </div>
            {locate}
          </Reasoning>
        </div>
      );
    case 'reply':
      return (
        <ExpandableLine
          line={{
            icon: MessageSquareText,
            label: '回覆',
            summary: row.summary,
            attribution: row.attribution,
            ...(row.entry.streaming ? { meta: '輸出中' } : {}),
          }}
        >
          <div className="text-body">
            <MarkdownText text={row.entry.text} headingBase={2} streaming={row.entry.streaming} />
          </div>
          {locate}
        </ExpandableLine>
      );
    case 'tool':
      return (
        <ExpandableLine
          line={{
            icon: Wrench,
            label: row.title,
            summary: row.summary,
            attribution: row.attribution,
            meta: toolMeta(row),
            time: toolTime(row),
            ...(row.entry.status === 'failed' && interruptedOf(row.entry) === undefined
              ? { tone: 'danger' as const }
              : {}),
          }}
        >
          <ToolDetail row={row} names={names} />
          {row.subagentRunId !== undefined && (
            <SnapshotBlock testId="trace-subagent-block" title={SUBAGENT_CALLS_TITLE}>
              <SubagentCalls
                runId={row.subagentRunId}
                parentCutByClock={row.parentCutByClock === true}
              />
            </SnapshotBlock>
          )}
          {locate}
        </ExpandableLine>
      );
    case 'call':
      return <CallRow row={row}>{locate}</CallRow>;
    case 'signal':
      return (
        <StaticLine
          icon={row.signal === 'reminder' ? Repeat : Info}
          label={SIGNAL_LABEL[row.signal]}
          summary={row.summary}
          time={<span data-testid="trace-time">{clockText(row.time)}</span>}
        />
      );
    case 'decision':
      return <StaticLine icon={ShieldCheck} label="決定" summary={row.summary} />;
    case 'answer':
      return <StaticLine icon={CircleHelp} label="回答" summary={row.summary} />;
    case 'compaction':
      return <TraceCompaction entry={row.entry} locate={locate} />;
    case 'ending':
      return (
        <StaticLine
          icon={OctagonAlert}
          label={ENDING_LABEL[row.reason]}
          summary={
            row.reason === 'stopped' || row.reason === 'timed-out' || row.reason === 'blocked'
              ? ''
              : row.summary
          }
          attribution={row.attribution}
          {...(row.reason === 'failed' ? { tone: 'danger' as const } : {})}
        />
      );
  }
}

export const TraceRowView = memo(
  function TraceRowView({
    row,
    names,
    missing,
    loadable = false,
    onLocate,
  }: {
    row: TraceRow;
    names: ReadonlyMap<string, string>;
    /** 上一次按這一列的定位找不到。 */
    missing: boolean;
    /**
     * 這一列現在沒有地方可定位，但載入更早的對話之後就有（投影有、內文沒載入的呼叫，#1601）：照樣畫定位鈕，
     * 按下去由面板先載到那一輪再定位。
     */
    loadable?: boolean;
    onLocate: (row: TraceRow) => void;
  }) {
    const canLocate = row.target !== undefined || loadable;
    const open = expandable(row);
    return (
      <li data-testid="trace-row" data-kind={row.kind} data-row-key={row.key}>
        <div className="flex items-start gap-1">
          <div className="min-w-0 flex-1">
            <RowBody
              row={row}
              names={names}
              locate={
                canLocate && open ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className="text-muted-foreground mt-1 min-h-11 text-ui lg:min-h-9"
                    aria-label={`${TRACE_LOCATE_LABEL}：${rowLabel(row)}`}
                    data-testid="trace-locate"
                    onClick={() => onLocate(row)}
                  >
                    <LocateFixed aria-hidden />
                    {TRACE_LOCATE_LABEL}
                  </Button>
                ) : null
              }
            />
          </div>
          {canLocate && !open && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-muted-foreground size-11 shrink-0 lg:size-9"
              aria-label={`${TRACE_LOCATE_LABEL}：${rowLabel(row)}`}
              title={TRACE_LOCATE_LABEL}
              data-testid="trace-locate"
              onClick={() => onLocate(row)}
            >
              <LocateFixed aria-hidden />
            </Button>
          )}
        </div>
        {missing && (
          // 只畫給看得見的人；讀屏由面板那一格 live region 唸同一句。
          <p className="text-muted-foreground px-2 pb-2 text-tip" data-testid="trace-missing">
            {TRACE_TARGET_MISSING_TEXT}
          </p>
        )}
      </li>
    );
  },
  (previous, next) =>
    sameRow(previous.row, next.row) &&
    previous.names === next.names &&
    previous.missing === next.missing &&
    previous.loadable === next.loadable &&
    previous.onLocate === next.onLocate,
);

/** 定位鈕的名稱帶上這一列是什麼，同一頁十幾顆鈕才分得出來。 */
function rowLabel(row: TraceRow): string {
  switch (row.kind) {
    case 'input':
    case 'notice':
    case 'reply':
    case 'decision':
    case 'answer':
      return row.summary;
    case 'agent-message':
      return row.caption;
    case 'thinking':
      return '思考過程';
    case 'tool':
      return `${row.title} ${row.summary}`.trim();
    case 'compaction':
      return '壓縮';
    case 'ending':
      return ENDING_LABEL[row.reason];
    case 'call':
      return `模型呼叫 #${row.n}`;
    case 'signal':
      return row.summary;
  }
}
