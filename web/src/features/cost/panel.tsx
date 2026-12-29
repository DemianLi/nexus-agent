/**
 * 右側欄的「成本」分頁：總用量多少、花在哪一輪，加上子代理各自的用量。整體限制在 `docs/reference/usage-pages.md`，
 * 版型在 `docs/development/web-ui.md`。
 *
 * **有用量投影時**（`projections['token-meter']`）畫 `structured.tsx`；數字只有一個來源，見 `token-meter-view.ts`。
 *
 * **沒有用量投影時**（舊伺服器、插件關了、拋過、版本不認得）：
 * - 數字來自總帳，不是從畫面加的：主對話讀 `tokenUsage`；背景子代理每個 `runId` 一列，取自 `subagentHistory` 那一頁
 *   （`subagent-usage.ts`）。
 * - 只在看得見時訂閱與讀取。內容那一層 `memo`：看得見時逐字片段會讓這裡重新取快照，但總帳的身分只在值變了才換。
 *
 * 375／768 單欄，可點的高度 44px（`min-h-11`）。
 */

import { tokenUsageOf } from '@nexus/wire';
import type { WireTokenUsage } from '@nexus/wire';
import { RefreshCw } from 'lucide-react';
import { memo } from 'react';

import { Button } from '@/components/ui/button';
import { ExpandRow, FieldRows, Section, TotalBlock } from '@/features/cost/blocks';
import { COST_NO_USAGE, COST_SUBAGENTS_TITLE, StructuredCost } from '@/features/cost/structured';
import type { SubagentUsageLoader } from '@/features/cost/subagent-usage';
import { bucketRows, tokenMeterOf } from '@/features/cost/token-meter-view';
import { useSubagentUsages } from '@/features/cost/use-subagent-usages';
import type { SubagentUsageSlot } from '@/features/cost/use-subagent-usages';
import { barSegments, cacheSplitUnknown, usageLines } from '@/features/cost/view';
import { useStableNames, subagentLabel } from '@/features/tool';
import type { PanelBodyProps } from '@/shared/right-sidebar/api';
import { useVisibleSnapshot } from '@/shared/lib/use-visible-snapshot';
import { usageBuckets } from '@/shared/lib/usage-view';

export {
  COST_NO_USAGE,
  COST_REVEAL_GONE_TEXT,
  COST_REVEAL_LABEL,
  COST_SUBAGENT_PENDING,
  COST_SUBAGENTS_TITLE,
} from '@/features/cost/structured';

export const COST_EMPTY_TEXT = '尚無資料';
export const COST_RELOAD_LABEL = '重新讀取';
export const COST_SUBAGENT_LOADING = '讀取中…';

function Totals({ tokenUsage }: { tokenUsage: WireTokenUsage | null }) {
  const buckets = usageBuckets(tokenUsage);
  if (buckets.total === 0) {
    return <p className="text-muted-foreground text-body">{COST_NO_USAGE}</p>;
  }
  return (
    <TotalBlock
      field={buckets.cacheInInput ? 'tokensTotal' : 'tokensTotalBuckets'}
      total={buckets.total}
      lower
      bar={cacheSplitUnknown(buckets) ? undefined : barSegments(buckets, buckets.total, false)}
      lines={usageLines(buckets, buckets.total, false)}
      summary={0}
    />
  );
}

function SubagentRow({
  runId,
  label,
  slot,
}: {
  runId: string;
  label: string;
  slot: SubagentUsageSlot | undefined;
}) {
  const buckets = slot?.usage === undefined ? undefined : usageBuckets(slot.usage.tokenUsage);
  const head = (
    <span className="flex min-w-0 items-baseline gap-2 text-body tabular-nums">
      <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
      {slot?.error !== undefined ? (
        <span className="text-destructive" data-testid="cost-subagent-error">
          讀不回來：{slot.error}
        </span>
      ) : buckets === undefined ? (
        <span className="text-muted-foreground shrink-0">{COST_SUBAGENT_LOADING}</span>
      ) : (
        <span className="text-muted-foreground shrink-0">
          {buckets.total === 0 ? COST_NO_USAGE : `${buckets.total.toLocaleString('en-US')}（下限）`}
        </span>
      )}
    </span>
  );
  return (
    <li data-testid="cost-subagent" data-run-id={runId}>
      {slot?.error !== undefined || buckets === undefined || buckets.total === 0 ? (
        <div className="flex min-h-11 flex-col justify-center px-2">{head}</div>
      ) : (
        <ExpandRow summary={head}>
          <FieldRows rows={bucketRows(buckets, true)} />
        </ExpandRow>
      )}
    </li>
  );
}

function Subagents({
  names,
  load,
  visible,
}: {
  names: ReadonlyMap<string, string>;
  load: SubagentUsageLoader;
  visible: boolean;
}) {
  const runIds = [...names.keys()];
  const { slots, reload } = useSubagentUsages(load, runIds, visible);
  const loading = [...slots.values()].some((slot) => slot.loading);
  return (
    <Section title={COST_SUBAGENTS_TITLE} testId="cost-subagents">
      {runIds.length === 0 ? (
        <p className="text-muted-foreground text-body">這條對話裡還沒有派出背景子代理</p>
      ) : (
        <>
          {/* 重新讀取不另開 live region（#1290）：只唸得出「開始讀」，讀完的結果不唸，反而多一格。讀取中的列自己寫「讀取中…」。 */}
          <ul role="list" className="divide-border divide-y">
            {runIds.map((runId) => (
              <SubagentRow
                key={runId}
                runId={runId}
                label={subagentLabel(names, runId)}
                slot={slots.get(runId)}
              />
            ))}
          </ul>
          <Button
            type="button"
            variant="outline"
            className="h-11 w-full lg:h-9"
            data-testid="cost-subagent-reload"
            disabled={loading}
            onClick={reload}
          >
            <RefreshCw aria-hidden />
            {COST_RELOAD_LABEL}
          </Button>
        </>
      )}
    </Section>
  );
}

interface CostViewProps {
  tokenUsage: WireTokenUsage | null;
  names: ReadonlyMap<string, string>;
  loadSubagentUsage: SubagentUsageLoader | undefined;
  visible: boolean;
}

const CostView = memo(function CostView({
  tokenUsage,
  names,
  loadSubagentUsage,
  visible,
}: CostViewProps) {
  return (
    <section
      aria-label="這條對話的成本"
      className="min-h-0 flex-1 overflow-y-auto px-3 py-3"
      data-testid="right-sidebar-panel-cost"
      // 可捲動的區塊要能用鍵盤捲：進 Tab 順序（同觀測與計劃分頁，§8）。
      tabIndex={0}
    >
      <Section title="總用量" testId="cost-totals">
        <Totals tokenUsage={tokenUsage} />
      </Section>
      {loadSubagentUsage !== undefined && (
        <Subagents names={names} load={loadSubagentUsage} visible={visible} />
      )}
    </section>
  );
});

export function CostBody({ visible, sources }: PanelBodyProps) {
  const state = useVisibleSnapshot(sources.conversation, visible);
  const names = useStableNames(state?.entries ?? NO_ENTRIES);
  if (state === undefined) {
    return (
      <p
        className="text-muted-foreground flex flex-1 items-center justify-center px-6 text-center text-body"
        data-testid="right-sidebar-panel-cost"
      >
        {COST_EMPTY_TEXT}
      </p>
    );
  }
  const meter = tokenMeterOf(state.projections);
  if (meter !== undefined) return <StructuredCost state={state} meter={meter} names={names} />;
  return (
    <CostView
      tokenUsage={tokenUsageOf(state.projections)}
      names={names}
      loadSubagentUsage={sources.subagentUsage}
      visible={visible}
    />
  );
}

const NO_ENTRIES: never[] = [];
