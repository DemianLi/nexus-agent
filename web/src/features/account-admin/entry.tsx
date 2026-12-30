import { UsersRound } from 'lucide-react';
import { lazy, useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { listAccounts, type Fetch } from '@/features/account-admin/api';
import { ADMIN_COPY } from '@/features/account-admin/copy';
import { Deferred, PANEL_LOAD_FAILED_TEXT } from '@/shared/lib/deferred';

const AdminPanel = lazy(() =>
  import('@/features/account-admin/panel').then((m) => ({ default: m.AdminPanel })),
);

/**
 * 這個登入能不能管帳號。**由 serve 決定**：讀一次清單，拿到清單（兩種管理員）才是 `true`；一般使用者被角色閘擋成 403。
 * serve 沒有「我是誰」的端點，畫面也不另記角色。讀到之前、讀不到都是 `false`。
 */
export function useAccountAdminAccess(fetch?: Fetch): boolean {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    void listAccounts(fetch).then((result) => setAllowed(result.kind === 'ok'));
  }, [fetch]);
  return allowed;
}

/**
 * 頂列的帳號管理鈕（主題鈕左邊，圖示鈕），按下去開帳號管理的對話框。只在 {@link useAccountAdminAccess} 是 `true` 時掛。
 * 對話框每次打開都重讀清單，關掉就整個卸載（剛發的符記跟著丟掉）。
 */
export function AccountAdminEntry({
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
    <AccountAdminDialog
      open={open}
      onOpenChange={setOpen}
      {...(fetch === undefined ? {} : { fetch })}
      onSignedOut={onSignedOut}
    >
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className={className}
            aria-label={ADMIN_COPY.open}
          />
        }
      >
        <UsersRound aria-hidden />
      </DialogTrigger>
    </AccountAdminDialog>
  );
}

/** 對話框本身。鈕不在這裡的（窄螢幕收進頂列的選單）由呼叫端給 `open`；`children` 是開它的鈕。 */
export function AccountAdminDialog({
  open,
  onOpenChange,
  fetch,
  onSignedOut,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly fetch?: Fetch;
  readonly onSignedOut: () => void;
  readonly children?: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {children}
      <DialogContent className="flex max-h-[calc(100svh-2rem)] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{ADMIN_COPY.title}</DialogTitle>
          <DialogDescription>{ADMIN_COPY.description}</DialogDescription>
        </DialogHeader>
        <Deferred
          fallback={<p className="text-tip text-muted-foreground">{ADMIN_COPY.loading}</p>}
          failed={<p className="text-tip text-destructive">{PANEL_LOAD_FAILED_TEXT}</p>}
        >
          <AdminPanel {...(fetch === undefined ? {} : { fetch })} onSignedOut={onSignedOut} />
        </Deferred>
      </DialogContent>
    </Dialog>
  );
}
