/** 「整條對話」那一行。token 不在這裡（#3036「同一件事只由一處講」）。 */

import { memo } from 'react';

import { sameOverview } from '@/features/trace/overview';
import type { SessionOverview } from '@/features/trace/overview';
import { durationText } from '@/features/trace/trajectory-view';

export const OVERVIEW_TITLE = '整條對話';

/** 拿不到的不寫，不補 0。 */
function parts(overview: SessionOverview): string[] {
  const { turns, calls, modelMs, toolCalls, toolMs, waitMs } = overview;
  const out: string[] = [];
  if (turns !== undefined) out.push(`${turns} 輪`);
  if (calls !== undefined || modelMs !== undefined) {
    out.push(
      [
        '模型',
        ...(calls === undefined ? [] : [`${calls} 次`]),
        ...(modelMs === undefined ? [] : [durationText(modelMs)]),
      ].join(' '),
    );
  }
  if (toolCalls !== undefined || toolMs !== undefined) {
    out.push(
      [
        '工具',
        ...(toolCalls === undefined ? [] : [`${toolCalls} 次`]),
        ...(toolMs === undefined ? [] : [`${durationText(toolMs)}（加總）`]),
      ].join(' '),
    );
  }
  if (waitMs !== undefined) out.push(`等核准 ${durationText(waitMs)}`);
  return out;
}

export const OverviewView = memo(
  function OverviewView({ overview }: { overview: SessionOverview }) {
    return (
      <p
        className="border-border text-muted-foreground mt-3 border-t px-2 pt-2 text-tip tabular-nums"
        data-testid="trace-overview"
      >
        <span className="text-foreground mr-2">{OVERVIEW_TITLE}</span>
        {parts(overview).join(' · ')}
      </p>
    );
  },
  (previous, next) => sameOverview(previous.overview, next.overview),
);
