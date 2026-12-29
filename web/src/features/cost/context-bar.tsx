import type { BreakdownRow } from '@/shared/lib/context-meter-view';

/** 組成三段的顏色；明細的色塊與比例條用同一份。對比由 `styles/tokens-contrast.test.ts` 量。 */
export const CONTEXT_PART_TINT: Record<BreakdownRow['part'], string> = {
  system: 'bg-muted-foreground',
  tools: 'bg-status-done/80',
  messages: 'bg-status-done',
};

/**
 * 脈絡的比例條：系統提示、工具定義、對話、剩下的，寬度照 token 數分。是 0 的那一段不畫，才不會多出一道縫。
 * 對報讀器隱藏：呼叫端要用文字講同一件事。
 */
export function ContextBar({
  parts,
  free,
}: {
  readonly parts: readonly Pick<BreakdownRow, 'part' | 'tokens'>[];
  readonly free: number;
}) {
  const segments = [
    ...parts.map((row) => ({
      key: row.part,
      tokens: row.tokens,
      tint: CONTEXT_PART_TINT[row.part],
    })),
    { key: 'free', tokens: free, tint: 'bg-muted' },
  ].filter((segment) => segment.tokens > 0);
  return (
    <div
      aria-hidden="true"
      data-testid="context-bar"
      className="flex h-2 gap-0.5 overflow-hidden rounded-full"
    >
      {segments.map((segment) => (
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
