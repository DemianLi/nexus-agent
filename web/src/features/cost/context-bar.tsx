import type { BreakdownRow } from '@/shared/lib/context-meter-view';

/** 組成三段的顏色；明細的色塊與比例條用同一份。對比由 `styles/tokens-contrast.test.ts` 量。 */
export const CONTEXT_PART_TINT: Record<BreakdownRow['part'], string> = {
  system: 'bg-muted-foreground',
  tools: 'bg-status-done/80',
  messages: 'bg-status-done',
};

/** 成本分頁用量各桶的底色。 */
export const USAGE_TINT = {
  input: 'bg-status-done',
  cacheRead: 'bg-status-done/80',
  cacheWrite: 'bg-foreground',
  output: 'bg-muted-foreground',
} as const;

/** 比例條的一段。 */
export interface BarSegment {
  readonly key: string;
  readonly tokens: number;
  readonly tint: string;
}

/**
 * 比例條：寬度照各段的 token 數分。是 0 的那一段不畫，才不會多出一道縫。
 * 對報讀器隱藏：呼叫端要用文字講同一件事。
 */
export function ContextBar({ segments }: { readonly segments: readonly BarSegment[] }) {
  return (
    <div
      aria-hidden="true"
      data-testid="context-bar"
      className="flex h-2 gap-0.5 overflow-hidden rounded-full"
    >
      {segments
        .filter((segment) => segment.tokens > 0)
        .map((segment) => (
          <div
            key={segment.key}
            data-part={segment.key}
            className={`min-w-0 basis-0 ${segment.tint}`}
            style={{ flexGrow: segment.tokens }}
          />
        ))}
    </div>
  );
}
