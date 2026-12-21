import { Server } from 'lucide-react';
import { lazy, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { canManageMcp, type Fetch } from '@/features/mcp-admin/api';
import { MCP_ADMIN_COPY } from '@/features/mcp-admin/copy';
import { Deferred, PANEL_LOAD_FAILED_TEXT } from '@/shared/lib/deferred';

const McpAdminPanel = lazy(() =>
  import('@/features/mcp-admin/panel').then((m) => ({ default: m.McpAdminPanel })),
);

/**
 * 這個登入能不能管 MCP 連線。**由 serve 決定**：`HEAD` 回 204（developer-admin，且有宿主）才是 `true`；
 * 其他角色 403、`single` 409。這一下不碰宿主、不記稽核。讀到之前、讀不到都是 `false`。
 */
export function useMcpAdminAccess(fetch?: Fetch): boolean {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    void canManageMcp(fetch).then(setAllowed);
  }, [fetch]);
  return allowed;
}

/**
 * 頂列的 MCP 連線鈕（帳號管理鈕左邊，圖示鈕），按下去開對話框。只在 {@link useMcpAdminAccess} 是 `true` 時掛。
 * 對話框每次打開都重讀每台的狀態，關掉就整個卸載。
 */
export function McpAdminEntry({
  className,
  fetch,
  onSignedOut,
}: {
  readonly className?: string;
  readonly fetch?: Fetch;
  readonly onSignedOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className={className}
            aria-label={MCP_ADMIN_COPY.open}
          />
        }
      >
        <Server aria-hidden />
      </DialogTrigger>
      <DialogContent className="flex max-h-[calc(100svh-2rem)] flex-col sm:max-w-2xl">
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
