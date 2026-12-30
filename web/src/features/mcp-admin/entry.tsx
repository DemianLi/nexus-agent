import { lazy, useEffect, useState } from 'react';
import type { RefObject } from 'react';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { canManageMcp, type Fetch } from '@/features/mcp-admin/api';
import { MCP_ADMIN_COPY } from '@/features/mcp-admin/copy';
import { Deferred, PANEL_LOAD_FAILED_TEXT } from '@/shared/lib/deferred';

const McpAdminPanel = lazy(() =>
  import('@/features/mcp-admin/panel').then((m) => ({ default: m.McpAdminPanel })),
);

/**
 * 這個登入能不能管 MCP 連線。**由 serve 決定**：`HEAD` 回 204（developer-admin，且有宿主）才是 `true`；
 * 讀到之前、讀不到都是 `false`。
 */
export function useMcpAdminAccess(fetch?: Fetch): boolean {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    void canManageMcp(fetch).then(setAllowed);
  }, [fetch]);
  return allowed;
}

/**
 * MCP 連線的對話框，打開它的鈕在頂列（`app/top-bar.tsx`）。
 *
 * @param finalFocus - 關掉時焦點給誰。視窗變寬變窄會換一顆鈕，不能只記打開時的那一顆。
 */
export function McpAdminDialog({
  open,
  onOpenChange,
  fetch,
  onSignedOut,
  finalFocus,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly fetch?: Fetch;
  readonly onSignedOut: () => void;
  readonly finalFocus?: RefObject<HTMLElement | null>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        finalFocus={finalFocus}
        className="flex max-h-[calc(100svh-2rem)] flex-col sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle>{MCP_ADMIN_COPY.title}</DialogTitle>
          <DialogDescription>{MCP_ADMIN_COPY.description}</DialogDescription>
        </DialogHeader>
        <Deferred
          fallback={<p className="text-tip text-muted-foreground">{MCP_ADMIN_COPY.loading}</p>}
          failed={<p className="text-tip text-destructive">{PANEL_LOAD_FAILED_TEXT}</p>}
        >
          <McpAdminPanel {...(fetch === undefined ? {} : { fetch })} onSignedOut={onSignedOut} />
        </Deferred>
      </DialogContent>
    </Dialog>
  );
}
