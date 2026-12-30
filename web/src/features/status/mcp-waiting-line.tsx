import { mcpWaitingOf, type WireProjection } from '@nexus/wire';
import { Unplug } from 'lucide-react';

import { Surface } from '@/shared/blocks/surface';

/** 那一行的字。 */
export function mcpWaitingText(servers: readonly string[]): string {
  return `${servers.map((name) => `「${name}」`).join('、')}還沒連上，再問一次會重新嘗試。`;
}

/**
 * 輸入框上方的一行：哪幾台 MCP 服務還沒連上（[#4641](https://github.com/DemianLi/nexus-agent/issues/4641)）。
 * 沒有就不畫。不開 live region：它跟著提問出現，不該蓋過回覆的報讀。已封存的對話由呼叫端不畫。
 */
export function McpWaitingLine({
  projections,
}: {
  readonly projections: Readonly<Record<string, WireProjection>>;
}) {
  const servers = mcpWaitingOf(projections);
  if (servers.length === 0) return null;
  const text = mcpWaitingText(servers);
  return (
    <Surface
      tone="docked"
      role="group"
      aria-label={text}
      data-testid="mcp-waiting-line"
      className="text-muted-foreground mb-2 flex min-w-0 items-center gap-2 px-3 py-2 text-tip"
    >
      <Unplug aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 wrap-anywhere">{text}</span>
    </Surface>
  );
}
