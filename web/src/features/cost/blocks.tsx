/** 成本分頁兩條路（有投影、沒有投影）共用的幾塊畫面。 */

import { Chevron } from '@/shared/blocks/chevron';
import { RowTrigger } from '@/shared/blocks/row-trigger';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { ContextBar, USAGE_TINT } from '@/features/cost/context-bar';
import type { BarSegment } from '@/features/cost/context-bar';
import { caliberOf } from '@/features/cost/token-meter-view';
import type { FieldRow } from '@/features/cost/token-meter-view';
import type { UsageLine } from '@/features/cost/view';
import { NOT_RECORDED } from '@/shared/lib/usage-view';

export function Section({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-1.5 px-2 py-3" data-testid={testId} aria-label={title}>
      <h2 className="text-muted-foreground text-ui font-medium">{title}</h2>
      {children}
    </section>
  );
}

/** 兩欄清單，每一格帶 `data-field`（口徑表的鍵）：每個數字都找得到它的口徑句。 */
export function FieldRows({ rows }: { rows: readonly FieldRow[] }) {
  return (
    <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
      {rows.map(([field, label, value]) => (
        <div key={field} className="contents" data-field={field}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="text-right">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 點開看明細的一列：整列是鈕。 */
export function ExpandRow({
  summary,
  children,
}: {
  summary: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Collapsible>
      <RowTrigger fit="bare" className="py-1.5">
        <span className="flex min-w-0 flex-1 flex-col gap-1">{summary}</span>
        <Chevron />
      </RowTrigger>
      <CollapsibleContent className="space-y-2 px-2 pt-1 pb-2 text-body">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** 總用量：主數字、（資料不全的那句話）、比例條、各桶那幾行。 */
export function TotalBlock({
  field,
  total,
  lower,
  note,
  bar,
  lines,
  summary,
}: {
  field: string;
  total: number;
  lower: boolean;
  note?: string | undefined;
  bar: readonly BarSegment[] | undefined;
  lines: readonly UsageLine[];
  /** 生摘要的 token；0 就不畫。 */
  summary: number;
}) {
  return (
    <div className="space-y-2">
      <p className="tabular-nums" data-field={field}>
        <span className="text-stat" data-testid="cost-total-number">
          {total.toLocaleString('en-US')}
        </span>{' '}
        <span className="text-muted-foreground text-ui">token{lower ? '（下限）' : ''}</span>
      </p>
      {note !== undefined && (
        <p className="text-muted-foreground text-tip" data-testid="cost-gap">
          {note}
        </p>
      )}
      {bar !== undefined && <ContextBar segments={bar} />}
      <ul role="list" className="text-body">
        {lines.map((line) => (
          <li
            key={line.key}
            className="flex items-center gap-2 tabular-nums"
            data-testid="cost-line"
            data-field={line.field}
          >
            {bar !== undefined && (
              <span
                aria-hidden="true"
                className={`size-2 shrink-0 rounded-xs ${USAGE_TINT[line.key]}`}
              />
            )}
            <span className="mr-auto">{line.label}</span>
            <span data-value="">
              {line.tokens === undefined ? NOT_RECORDED : line.tokens.toLocaleString('en-US')}
            </span>
            {line.share !== undefined && (
              <span className="min-w-10 text-right" data-field="share">
                {line.share}
              </span>
            )}
          </li>
        ))}
      </ul>
      {summary > 0 && (
        <p
          className="text-muted-foreground flex flex-wrap justify-between gap-x-3 text-tip tabular-nums"
          data-field="summaryTokens"
          data-testid="cost-summary-line"
        >
          <span>生摘要（不含在總用量裡）</span>
          <span className="ml-auto">{summary.toLocaleString('en-US')}</span>
        </p>
      )}
    </div>
  );
}

/** 「數字怎麼算」：列出的項目就是畫面上有的欄位。 */
export function Calibers({ rows }: { rows: readonly (readonly [string, string])[] }) {
  const fields = new Map(rows);
  return (
    <Collapsible data-testid="cost-calibers">
      <RowTrigger fit="bare" className="justify-between text-ui lg:min-h-9">
        數字怎麼算
        <Chevron />
      </RowTrigger>
      <CollapsibleContent className="px-2">
        <ul className="text-muted-foreground flex list-disc flex-col gap-1 pb-2 pl-4 text-tip">
          {[...fields].map(([field, label]) => (
            <li key={field} data-caliber={field}>
              <span className="text-foreground">{label}</span>：{caliberOf(field) ?? ''}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}
