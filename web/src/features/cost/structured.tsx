/** 成本分頁有用量投影時的內容：總用量、每一輪、子代理、更多，由上到下。 */

import type { ConversationState, TokenMeterView } from '@nexus/wire';
import { LocateFixed } from 'lucide-react';
import { memo } from 'react';

import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { Calibers, ExpandRow, FieldRows, Section, TotalBlock } from '@/features/cost/blocks';
import { ContextBar } from '@/features/cost/context-bar';
import {
  costShares,
  costSubagents,
  costTurnRows,
  distributionRows,
  revealableSeqs,
  rowTokens,
  sameTurnRow,
  spanRows,
  subagentTitles,
  tokensWithSubagents,
} from '@/features/cost/token-meter-view';
import type { CostSubagent, CostTurnRow, FieldRow } from '@/features/cost/token-meter-view';
import { Rows } from '@/features/cost/usage-rows';
import {
  barSegments,
  cacheSplitUnknown,
  isLowerBound,
  spanTotal,
  summaryTokens,
  totalField,
  usageGap,
  usageLines,
} from '@/features/cost/view';
import { turnPrompts } from '@/features/trace';
import { Chevron } from '@/shared/blocks/chevron';
import { RowTrigger } from '@/shared/blocks/row-trigger';
import { useRightSidebar } from '@/shared/right-sidebar/context';
import { exactTokens, usageBuckets } from '@/shared/lib/usage-view';

export const COST_NO_USAGE = '還沒有用量';
export const COST_REVEAL_LABEL = '在觀測分頁看這一輪';
export const COST_REVEAL_GONE_TEXT = '觀測分頁已經沒有這一輪的資料';
export const COST_SUBAGENT_PENDING = '還沒有資料';
export const COST_SUBAGENTS_TITLE = '子代理（不含在總用量裡）';

const NO_REVEAL = () => {};

/** 一列上半：名稱、狀態、token、百分比。 */
function RowHead({
  name,
  detail,
  status,
  field,
  tokens,
  share,
}: {
  name: string;
  detail?: string;
  status?: string | undefined;
  field: string;
  tokens: string;
  share: string | undefined;
}) {
  return (
    <span className="flex min-w-0 items-baseline gap-2 text-body tabular-nums">
      <span className="shrink-0 font-medium">{name}</span>
      <span className="text-muted-foreground min-w-0 flex-1 truncate">{detail}</span>
      {status !== undefined && <span className="shrink-0 text-tip">{status}</span>}
      <span className="text-muted-foreground shrink-0" data-field={field}>
        {tokens}
      </span>
      {share !== undefined && (
        <span className="shrink-0 font-medium" data-field="share">
          {share}
        </span>
      )}
    </span>
  );
}

const TurnRow = memo(
  function TurnRow({ row }: { row: CostTurnRow }) {
    const sidebar = useRightSidebar();
    const reveal = sidebar?.revealTurn ?? NO_REVEAL;
    const describedBy = `cost-turn-gone-${row.seq}`;
    return (
      <li data-testid="cost-turn" data-seq={row.seq}>
        <ExpandRow
          summary={
            <>
              <RowHead
                name={`第 ${row.number} 輪`}
                detail={row.title}
                status={row.status}
                field={row.totalField}
                tokens={row.tokens}
                share={row.share}
              />
              <span className="block" style={{ width: `${row.width * 100}%` }}>
                <ContextBar segments={row.bar} />
              </span>
            </>
          }
        >
          <FieldRows rows={row.fields} />
          {sidebar !== undefined && (
            <>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 w-full lg:min-h-9"
                data-testid="cost-turn-reveal"
                disabled={!row.revealable}
                aria-describedby={row.revealable ? undefined : describedBy}
                onClick={() => reveal(row.seq)}
              >
                <LocateFixed aria-hidden />
                {COST_REVEAL_LABEL}
              </Button>
              {!row.revealable && (
                <p id={describedBy} className="text-muted-foreground text-tip">
                  {COST_REVEAL_GONE_TEXT}
                </p>
              )}
            </>
          )}
        </ExpandRow>
      </li>
    );
  },
  (a, b) => sameTurnRow(a.row, b.row),
);

/** 「更早的輪」與「不在任何一輪裡」那兩列。 */
function RestRow({
  testId,
  name,
  field,
  tokens,
  share,
  fields,
}: {
  testId: string;
  name: string;
  field: string;
  tokens: string;
  share: string | undefined;
  fields: readonly FieldRow[];
}) {
  return (
    <li data-testid={testId}>
      <ExpandRow summary={<RowHead name={name} field={field} tokens={tokens} share={share} />}>
        <FieldRows rows={fields} />
      </ExpandRow>
    </li>
  );
}

function SubagentRow({ subagent, label }: { subagent: CostSubagent; label: string }) {
  const { runId, mode, turn, view } = subagent;
  const head = (
    <span className="flex min-w-0 items-baseline gap-2 text-body tabular-nums">
      <span className="min-w-0 truncate font-medium">{label}</span>
      <span className="text-muted-foreground flex-1 text-tip">
        {turn === undefined ? '' : `第 ${turn + 1} 輪派出`}
      </span>
      {view === undefined ? (
        <span className="text-muted-foreground shrink-0" data-testid="cost-subagent-pending">
          {COST_SUBAGENT_PENDING}
        </span>
      ) : (
        <span className="text-muted-foreground shrink-0" data-field={totalField(view.session)}>
          {rowTokens(view.session)}
        </span>
      )}
    </span>
  );
  return (
    <li data-testid="cost-subagent" data-run-id={runId} data-mode={mode}>
      {view === undefined ? (
        <div className="flex min-h-11 flex-col justify-center px-2">{head}</div>
      ) : (
        <ExpandRow summary={head}>
          <FieldRows rows={spanRows(view.session)} />
        </ExpandRow>
      )}
    </li>
  );
}

function Distributions({ meter }: { meter: TokenMeterView }) {
  const { models, tools } = distributionRows(meter.session);
  if (models.length === 0 && tools.length === 0) return null;
  return (
    <Collapsible data-testid="cost-distributions">
      <RowTrigger fit="bare" className="justify-between text-ui lg:min-h-9">
        依模型、依工具
        <Chevron />
      </RowTrigger>
      <CollapsibleContent className="space-y-2 px-2 pb-2 text-body">
        {models.length > 0 && <Rows rows={models} />}
        {tools.length > 0 && <Rows rows={tools} />}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** 有用量投影：總用量、每一輪、子代理全部取自投影，不混 `sessionStats`。 */
export function StructuredCost({
  state,
  meter,
  names,
}: {
  state: ConversationState;
  meter: TokenMeterView;
  names: ReadonlyMap<string, string>;
}) {
  const turns = costTurnRows(meter, revealableSeqs(state), turnPrompts(state));
  const subagents = costSubagents(state, meter);
  const titles = subagentTitles(state.entries, subagents, names);
  const gap = usageGap(meter);
  const percent = costShares(meter);
  const buckets = usageBuckets(meter.session);
  const parts = [...meter.turns, ...(meter.earlier ? [meter.earlier] : []), meter.outside];
  // 有完整合計就用它；舊 server 沒有，用各段相加，列與主數字才對得起來。
  const total = meter.session.totalTokens ?? parts.reduce((sum, p) => sum + spanTotal(p), 0);
  const field = totalField(meter.session);
  const lines = usageLines(buckets, total, gap === undefined);
  const summary = summaryTokens(meter.session);
  const withSubagents = subagents.length > 0 ? tokensWithSubagents(meter, subagents) : undefined;
  const hasOutside = meter.outside.steps > 0 || spanTotal(meter.outside) > 0;
  const empty = meter.session.steps === 0 && meter.session.toolCalls === 0;

  // 畫面上有的欄位（收著的明細也算），「數字怎麼算」照這份列。
  const calibers: (readonly [string, string])[] = [];
  const note = (rows: readonly FieldRow[]) => {
    for (const [key, label] of rows) calibers.push([key, label]);
  };
  if (!empty) {
    calibers.push([field, '總用量與各列的 token']);
    for (const line of lines) calibers.push([line.field, line.label]);
    if (percent !== undefined) calibers.push(['share', '百分比']);
    if (summary > 0) calibers.push(['summaryTokens', '生摘要']);
  }
  for (const row of turns) {
    calibers.push([row.totalField, '總用量與各列的 token']);
    note(row.fields);
  }
  if (meter.earlier !== undefined) {
    calibers.push([totalField(meter.earlier), '總用量與各列的 token']);
    note(spanRows(meter.earlier));
  }
  if (hasOutside) {
    calibers.push([totalField(meter.outside), '總用量與各列的 token']);
    note(spanRows(meter.outside));
  }
  for (const { view } of subagents) {
    if (view === undefined) continue;
    calibers.push([totalField(view.session), '總用量與各列的 token']);
    note(spanRows(view.session));
  }
  if (withSubagents !== undefined) calibers.push(['subagentTokens', '含子代理的 token']);

  return (
    <section
      aria-label="這條對話的成本"
      className="min-h-0 flex-1 overflow-y-auto px-3 py-3"
      data-testid="right-sidebar-panel-cost"
      data-structured=""
      // 可捲動的區塊要能用鍵盤捲：進 Tab 順序（同觀測與計劃分頁，§8）。
      tabIndex={0}
    >
      <Section title="總用量" testId="cost-totals">
        {empty ? (
          <p className="text-muted-foreground text-body">{COST_NO_USAGE}</p>
        ) : (
          <TotalBlock
            field={field}
            total={total}
            lower={gap !== undefined || isLowerBound(meter.session)}
            note={gap}
            bar={cacheSplitUnknown(buckets) ? undefined : barSegments(buckets, total, false)}
            lines={lines}
            summary={summary}
          />
        )}
      </Section>
      <Section title="每一輪" testId="cost-turns">
        {turns.length === 0 && meter.earlier === undefined && !hasOutside ? (
          <p className="text-muted-foreground text-body">還沒有開過輪</p>
        ) : (
          <ol role="list" className="divide-border divide-y">
            {turns.map((row) => (
              <TurnRow key={row.key} row={row} />
            ))}
            {meter.earlier !== undefined && (
              <RestRow
                testId="cost-earlier"
                name={`更早的 ${meter.earlier.turns} 輪合計`}
                field={totalField(meter.earlier)}
                tokens={rowTokens(meter.earlier)}
                share={percent?.earlier}
                fields={spanRows(meter.earlier)}
              />
            )}
            {hasOutside && (
              <RestRow
                testId="cost-outside"
                name="不在任何一輪裡的用量"
                field={totalField(meter.outside)}
                tokens={rowTokens(meter.outside)}
                share={percent?.outside}
                fields={spanRows(meter.outside)}
              />
            )}
          </ol>
        )}
      </Section>
      <Section title={COST_SUBAGENTS_TITLE} testId="cost-subagents">
        {subagents.length === 0 ? (
          <p className="text-muted-foreground text-body">這條對話裡還沒有派出子代理</p>
        ) : (
          <ul role="list" className="divide-border divide-y">
            {subagents.map((subagent) => (
              <SubagentRow
                key={subagent.runId}
                subagent={subagent}
                label={titles.get(subagent.runId) ?? subagent.runId}
              />
            ))}
          </ul>
        )}
        {withSubagents !== undefined && (
          <p
            className="flex flex-wrap justify-between gap-x-3 px-2 text-body tabular-nums"
            data-field="subagentTokens"
          >
            <span className="text-muted-foreground">含子代理的 token</span>
            <span className="ml-auto">
              {exactTokens(withSubagents.total)}
              {withSubagents.complete ? '' : '（下限）'}
            </span>
          </p>
        )}
      </Section>
      <Section title="更多" testId="cost-more">
        <div className="divide-border divide-y">
          <Distributions meter={meter} />
          <Calibers rows={calibers} />
        </div>
      </Section>
    </section>
  );
}
