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
import { useFieldError } from '@/shared/lib/use-field-error';

type CreateField = 'id' | 'role' | 'password';

const FAILURE_FIELD: Readonly<Partial<Record<AdminFailure, CreateField>>> = {
  'invalid-id': 'id',
  exists: 'id',
  'too-short': 'password',
};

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
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const idRef = useRef<HTMLInputElement>(null);
  const roleRef = useRef<HTMLButtonElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const alertId = useId();
  const { message, fail, clear, errorIdFor, clearOnEdit } = useFieldError<CreateField>(alertId);
  const roleLabelId = useId();

  const fieldRefs: Readonly<Record<CreateField, { readonly current: HTMLElement | null }>> = {
    id: idRef,
    role: roleRef,
    password: passwordRef,
  };
  const reject = (text: string, field?: CreateField) => {
    fail(text, field === undefined ? [] : [field]);
    if (field !== undefined) fieldRefs[field].current?.focus();
  };
  const editRole = clearOnEdit('role', setRole);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy.current) return;
    const account = id.trim();
    if (account === '') return reject(ADMIN_COPY.missingId, 'id');
    if (role === undefined) return reject(ADMIN_COPY.missingRole, 'role');
    if (password === '') return reject(ADMIN_COPY.missingPassword, 'password');
    busy.current = true;
    setPending(true);
    clear();
    void createAccount({ id: account, role, password }, fetch).then((result) => {
      busy.current = false;
      setPending(false);
      if (result.kind === 'ok') return onCreated();
      const failure: AdminFailure = result.failure;
      if (failure === 'signed-out') return onSignedOut();
      reject(FAILURE_TEXT[failure], FAILURE_FIELD[failure]);
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent showCloseButton={false} className="sm:max-w-md" initialFocus={idRef}>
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
            onChange={clearOnEdit('id', setId)}
            autoComplete="off"
            errorId={errorIdFor('id')}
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
                  aria-describedby={errorIdFor('role')}
                  onClick={() => editRole(candidate)}
                >
                  {ROLE_LABEL[candidate]}
                </Button>
              ))}
            </div>
          </div>
          <Field
            label={ADMIN_COPY.password}
            value={password}
            onChange={clearOnEdit('password', setPassword)}
            errorId={errorIdFor('password')}
            type="password"
            autoComplete="new-password"
            inputRef={passwordRef}
          />
          <p id={alertId} role="alert" className="text-tip text-destructive">
            {message}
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
