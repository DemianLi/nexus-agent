import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';

import { Button } from '@/components/ui/button';
import { changePassword, type Fetch, type PasswordOutcome } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { Field, FormAlert } from '@/features/account/field';
import { useFieldError } from '@/shared/lib/use-field-error';

const FAILURE_TEXT: Record<Exclude<PasswordOutcome['kind'], 'ok' | 'signed-out'>, string> = {
  'too-short': ACCOUNT_COPY.tooShort,
  reused: ACCOUNT_COPY.reused,
  throttled: ACCOUNT_COPY.throttled,
  failed: ACCOUNT_COPY.passwordFailed,
  offline: ACCOUNT_COPY.offline,
};

type PasswordField = 'password' | 'confirm';

const FAILURE_FIELDS: Record<keyof typeof FAILURE_TEXT, readonly PasswordField[]> = {
  'too-short': ['password'],
  reused: ['password'],
  throttled: [],
  failed: [],
  offline: [],
};

/**
 * 強制改密碼：新密碼與確認，送 `auth/password`。serve 在改好之前除了改密碼與登出什麼都不給，所以這一步走完才算登入完成。
 *
 * 掛上時焦點落在新密碼欄（前一步的表單整個換掉了，焦點不搬就會丟到 body）。失敗時焦點留在原處；兩次不一樣時落在確認欄。
 *
 * @param onChanged - 改好了。
 * @param onSignedOut - 登入在這段時間失效了（401），要回到登入那一步。
 */
export function PasswordForm({
  onChanged,
  onSignedOut,
  fetch,
}: {
  readonly onChanged: () => void;
  readonly onSignedOut: () => void;
  readonly fetch?: Fetch;
}) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const alertId = useId();
  const { message, fail, clear, errorIdFor, clearOnEdit } = useFieldError<PasswordField>(alertId);

  useLayoutEffect(() => {
    passwordRef.current?.focus();
  }, []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy.current) return;
    if (password === '') {
      fail(ACCOUNT_COPY.missingNewPassword, ['password']);
      passwordRef.current?.focus();
      return;
    }
    if (confirm !== password) {
      fail(ACCOUNT_COPY.mismatch, ['confirm']);
      confirmRef.current?.focus();
      return;
    }
    busy.current = true;
    setPending(true);
    clear();
    void changePassword(password, fetch).then((outcome) => {
      busy.current = false;
      setPending(false);
      if (outcome.kind === 'ok') {
        onChanged();
        return;
      }
      if (outcome.kind === 'signed-out') {
        onSignedOut();
        return;
      }
      fail(FAILURE_TEXT[outcome.kind], FAILURE_FIELDS[outcome.kind]);
    });
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate aria-describedby={alertId}>
      <Field
        label={ACCOUNT_COPY.newPassword}
        value={password}
        onChange={clearOnEdit('password', setPassword)}
        errorId={errorIdFor('password')}
        type="password"
        autoComplete="new-password"
        inputRef={passwordRef}
      />
      <Field
        label={ACCOUNT_COPY.confirmPassword}
        value={confirm}
        onChange={clearOnEdit('confirm', setConfirm)}
        errorId={errorIdFor('confirm')}
        type="password"
        autoComplete="new-password"
        inputRef={confirmRef}
      />
      <FormAlert id={alertId} {...(message === undefined ? {} : { message })} />
      <Button type="submit" size="lg" className="h-11 lg:h-9" aria-disabled={pending || undefined}>
        {ACCOUNT_COPY.submitPassword}
      </Button>
    </form>
  );
}
