import type { AccountListEntry } from '@nexus/wire';
import { useCallback, useEffect, useRef, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  listAccounts,
  issueResetToken,
  setDisabled,
  type AccountList,
  type AdminFailure,
  type Fetch,
  type IssuedToken,
  type Result,
} from '@/features/account-admin/api';
import { ADMIN_COPY, FAILURE_TEXT, ROLE_LABEL } from '@/features/account-admin/copy';
import { CreateDialog } from '@/features/account-admin/create-dialog';
import { STATE_LABEL, formatTime, stateOf } from '@/features/account-admin/status';
import { TokenDialog } from '@/features/account-admin/token-dialog';

type Loaded =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly list: AccountList }
  | { readonly kind: 'failed'; readonly failure: AdminFailure };

/**
 * 帳號管理的內容：清單、建立、停用與啟用、發重設符記。
 *
 * - **操作鈕只照 serve 給的 `canManage` 畫**，建立的角色只照 `creatableRoles`：誰能動誰不在畫面上另算一份。
 * - **每次改動之後重讀清單**，狀態以 serve 回的為準。
 * - **符記只放在這個元件的 state**：關掉符記對話框就丟掉；整個畫面卸載（關掉帳號管理、重新整理）也跟著沒了。
 * - 登入失效（任一個請求回 401）交給 `onSignedOut`，走對話頁同一條導回登入頁的路。
 */
export function AdminPanel({
  fetch,
  onSignedOut,
}: {
  readonly fetch?: Fetch;
  readonly onSignedOut: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: 'loading' });
  const [error, setError] = useState('');
  const [issued, setIssued] = useState<(IssuedToken & { readonly account: string }) | undefined>();
  const [creating, setCreating] = useState(false);
  const busy = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const result = await listAccounts(fetch);
    if (!live.current) return;
    if (result.kind === 'ok') return setLoaded({ kind: 'ready', list: result.value });
    if (result.failure === 'signed-out') return onSignedOut();
    setLoaded({ kind: 'failed', failure: result.failure });
  }, [fetch, onSignedOut]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const run = <T,>(request: () => Promise<Result<T>>, done: (value: T) => void): void => {
    if (busy.current) return;
    busy.current = true;
    setError('');
    void request().then(async (result) => {
      busy.current = false;
      if (!live.current) return;
      if (result.kind === 'ok') done(result.value);
      else if (result.failure === 'signed-out') return onSignedOut();
      else setError(FAILURE_TEXT[result.failure]);
      await reload();
    });
  };

  const toggle = (account: AccountListEntry) =>
    run(
      () => setDisabled(account.id, !account.disabled, fetch),
      () => undefined,
    );

  const reset = (account: AccountListEntry) =>
    run(
      () => issueResetToken(account.id, fetch),
      (token) => setIssued({ ...token, account: account.id }),
    );

  return (
    <div className="flex min-h-0 flex-col gap-4">
      <p role="alert" className="text-tip text-destructive empty:hidden">
        {error}
      </p>
      {loaded.kind === 'loading' && (
        <p className="text-tip text-muted-foreground">{ADMIN_COPY.loading}</p>
      )}
      {loaded.kind === 'failed' && (
        <div className="flex flex-col items-start gap-2">
          <p className="text-tip text-destructive">{FAILURE_TEXT[loaded.failure]}</p>
          <Button
            type="button"
            variant="outline"
            className="h-11 lg:h-9"
            onClick={() => void reload()}
          >
            {ADMIN_COPY.retry}
          </Button>
        </div>
      )}
      {loaded.kind === 'ready' && (
        <>
          {loaded.list.creatableRoles.length > 0 && (
            <div>
              <Button type="button" className="h-11 lg:h-9" onClick={() => setCreating(true)}>
                {ADMIN_COPY.create}
              </Button>
            </div>
          )}
          <ul
            aria-label={ADMIN_COPY.list}
            className="flex min-h-0 flex-col divide-y overflow-y-auto"
          >
            {loaded.list.accounts.map((account) => (
              <AccountRow
                key={account.id}
                account={account}
                onToggle={() => toggle(account)}
                onReset={() => reset(account)}
              />
            ))}
          </ul>
          {creating && (
            <CreateDialog
              roles={loaded.list.creatableRoles}
              {...(fetch === undefined ? {} : { fetch })}
              onCancel={() => setCreating(false)}
              onSignedOut={onSignedOut}
              onCreated={() => {
                setCreating(false);
                void reload();
              }}
            />
          )}
        </>
      )}
      {issued !== undefined && (
        <TokenDialog
          account={issued.account}
          issued={issued}
          onClose={() => setIssued(undefined)}
        />
      )}
    </div>
  );
}

function AccountRow({
  account,
  onToggle,
  onReset,
}: {
  readonly account: AccountListEntry;
  readonly onToggle: () => void;
  readonly onReset: () => void;
}) {
  const state = stateOf(account);
  const lastLogin =
    account.lastLoginAt === null ? ADMIN_COPY.neverLoggedIn : formatTime(account.lastLoginAt);
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="truncate text-ui font-medium" title={account.id}>
          {account.id}
        </p>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-tip text-muted-foreground">
          <span>{ROLE_LABEL[account.role]}</span>
          <span aria-hidden>·</span>
          <Badge variant={state === 'active' ? 'secondary' : 'outline'}>{STATE_LABEL[state]}</Badge>
          <span aria-hidden>·</span>
          <span>
            {ADMIN_COPY.lastLogin} {lastLogin}
          </span>
          {account.hasPendingResetToken && (
            <Badge variant="outline">{ADMIN_COPY.pendingToken}</Badge>
          )}
        </p>
      </div>
      {account.canManage && (
        <div className="flex shrink-0 gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-11 lg:h-9"
            aria-label={`${account.disabled ? ADMIN_COPY.enable : ADMIN_COPY.disable} ${account.id}`}
            onClick={onToggle}
          >
            {account.disabled ? ADMIN_COPY.enable : ADMIN_COPY.disable}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="h-11 lg:h-9"
            aria-label={`${ADMIN_COPY.resetToken} ${account.id}`}
            onClick={onReset}
          >
            {ADMIN_COPY.resetToken}
          </Button>
        </div>
      )}
    </li>
  );
}
