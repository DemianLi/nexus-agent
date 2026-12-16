/** token 不在這裡（#3036「同一件事只由一處講」）。 */

import { ChevronRight } from 'lucide-react';
import { memo } from 'react';

import { Button } from '@/components/ui/button';
import { useRightSidebar } from '@/shared/right-sidebar/context';
import { sameOverview } from '@/features/trace/overview';
import type { SessionOverview } from '@/features/trace/overview';
import { durationText } from '@/features/trace/trajectory-view';

export const OVERVIEW_COST_LABEL = '到成本分頁';

export const OVERVIEW_LABEL = {
  turns: '輪數',
  calls: '模型呼叫',
  modelMs: '模型時間',
  toolMs: '工具時間（加總）',
  toolCalls: '工具呼叫',
  waitMs: '核准等待',
} as const;

type Field = keyof typeof OVERVIEW_LABEL;

const ORDER: readonly Field[] = ['turns', 'calls', 'modelMs', 'toolMs', 'toolCalls', 'waitMs'];

function valueText(field: Field, value: number): string {
  switch (field) {
    case 'turns':
      return String(value);
    case 'calls':
    case 'toolCalls':
      return `${value} 次`;
    case 'modelMs':
    case 'toolMs':
    case 'waitMs':
      return durationText(value);
  }
}

export const OverviewView = memo(
  function OverviewView({ overview }: { overview: SessionOverview }) {
    const sidebar = useRightSidebar();
    return (
      <section
        aria-label="這條對話的總覽"
        className="border-border mb-4 border-b px-2 pb-3"
        data-testid="trace-overview"
      >
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-3">
          {ORDER.map((field) => {
            const value = overview[field];
            if (value === undefined) return null;
            return (
              <div key={field} data-testid="trace-overview-item" data-field={field}>
                <dt className="text-muted-foreground text-tip">{OVERVIEW_LABEL[field]}</dt>
                <dd className="text-foreground text-ui tabular-nums">{valueText(field, value)}</dd>
              </div>
            );
          })}
        </dl>
        {sidebar !== undefined && (
          <Button
            type="button"
            variant="ghost"
            className="mt-2 h-11 w-full justify-between text-ui lg:h-9"
            data-testid="trace-overview-cost"
            onClick={(event) => sidebar.openPanel('cost', event.currentTarget)}
          >
            {OVERVIEW_COST_LABEL}
            <ChevronRight aria-hidden />
          </Button>
        )}
      </section>
    );
  },
  (previous, next) => sameOverview(previous.overview, next.overview),
);
