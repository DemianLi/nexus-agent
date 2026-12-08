import type { AccountRole } from '@nexus/wire';
import { useId, useRef, useState, type FormEvent } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { createAccount, type Fetch, type AdminFailure } from '@/features/account-admin/api';
import { ADMIN_COPY, FAILURE_TEXT, ROLE_LABEL } from '@/features/account-admin/copy';
import { Field } from '@/features/account-admin/field';

/**
 * 建立帳號：帳號、角色、初始密碼。角色只列 serve 說這個人建得了的（清單的 `creatableRoles`），只有一種就預先選好。
 * 漏填時說哪一欄並把焦點移過去，不送請求；serve 拒絕時焦點留在原處。
 *
 * @param onCreated - 建好了，呼叫端關掉對話框、重讀清單。
 * @param onSignedOut - 登入失效（401）。
 */
export function CreateDialog({
  roles,
  onCreated,
  onCancel,
  onSignedOut,
  fetch,
}: {
  readonly roles: readonly AccountRole[];
  readonly onCreated: () => void;
  readonly onCancel: () => void;
  readonly onSignedOut: () => void;
  readonly fetch?: Fetch;
}) {
  const [id, setId] = useState('');
  const [role, setRole] = useState<AccountRole | undefined>(
    roles.length === 1 ? roles[0] : undefined,
  );
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const idRef = useRef<HTMLInputElement>(null);
  const roleRef = useRef<HTMLButtonElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const alertId = useId();
  const roleLabelId = useId();

  const missing = (text: string, target: { current: HTMLElement | null }) => {
    setError(text);
    target.current?.focus();
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy.current) return;
    const account = id.trim();
    if (account === '') return missing(ADMIN_COPY.missingId, idRef);
    if (role === undefined) return missing(ADMIN_COPY.missingRole, roleRef);
    if (password === '') return missing(ADMIN_COPY.missingPassword, passwordRef);
    busy.current = true;
    setPending(true);
    setError('');
    void createAccount({ id: account, role, password }, fetch).then((result) => {
      busy.current = false;
      setPending(false);
      if (result.kind === 'ok') return onCreated();
      const failure: AdminFailure = result.failure;
      if (failure === 'signed-out') return onSignedOut();
      setError(FAILURE_TEXT[failure]);
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent showCloseButton={false} className="max-w-md sm:max-w-md" initialFocus={idRef}>
        <DialogHeader>
          <DialogTitle>{ADMIN_COPY.createTitle}</DialogTitle>
          <DialogDescription>{ADMIN_COPY.createHint}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={submit}
          noValidate
          aria-describedby={alertId}
        >
          <Field
            label={ADMIN_COPY.id}
            value={id}
            onChange={setId}
            autoComplete="off"
            inputRef={idRef}
          />
          <div className="flex flex-col gap-1.5">
            <span id={roleLabelId} className="text-ui font-medium">
              {ADMIN_COPY.role}
            </span>
            <div className="flex flex-wrap gap-2" role="group" aria-labelledby={roleLabelId}>
              {roles.map((candidate, index) => (
                <Button
                  key={candidate}
                  ref={index === 0 ? roleRef : undefined}
                  type="button"
                  variant={role === candidate ? 'default' : 'outline'}
                  className="h-11 lg:h-9"
                  aria-pressed={role === candidate}
                  onClick={() => setRole(candidate)}
                >
                  {ROLE_LABEL[candidate]}
                </Button>
              ))}
            </div>
          </div>
          <Field
            label={ADMIN_COPY.password}
            value={password}
            onChange={setPassword}
            type="password"
            autoComplete="new-password"
            inputRef={passwordRef}
          />
          <p id={alertId} role="alert" className="text-tip text-destructive">
            {error}
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={onCancel}>
              {ADMIN_COPY.cancel}
            </Button>
            <Button type="submit" className="h-11 lg:h-9" aria-disabled={pending || undefined}>
              {ADMIN_COPY.submitCreate}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
