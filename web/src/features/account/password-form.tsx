import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';

import { Button } from '@/components/ui/button';
import { changePassword, type Fetch, type PasswordOutcome } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { Field, FormAlert } from '@/features/account/field';

const FAILURE_TEXT: Record<Exclude<PasswordOutcome['kind'], 'ok' | 'signed-out'>, string> = {
  'too-short': ACCOUNT_COPY.tooShort,
  reused: ACCOUNT_COPY.reused,
  throttled: ACCOUNT_COPY.throttled,
  failed: ACCOUNT_COPY.passwordFailed,
  offline: ACCOUNT_COPY.offline,
};

/**
 * 強制改密碼：新密碼與確認，送 `auth/password`。serve 在改好之前除了改密碼與登出什麼都不給，所以這一步走完才算登入完成。
 *
 * 掛上時焦點落在新密碼欄（前一步的表單整個換掉了，焦點不搬就會丟到 body）；在 layout effect 裡搬，跟表單掛上同一次 commit，
 * 看得到這張表單時焦點已經在欄位上。失敗時焦點留在原處；兩次不一樣時落在確認欄。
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
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const alertId = useId();

  useLayoutEffect(() => {
    passwordRef.current?.focus();
  }, []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy.current) return;
    if (password === '') {
      setError(ACCOUNT_COPY.missingNewPassword);
      passwordRef.current?.focus();
      return;
    }
    if (confirm !== password) {
      setError(ACCOUNT_COPY.mismatch);
      confirmRef.current?.focus();
      return;
    }
    busy.current = true;
    setPending(true);
    setError(undefined);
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
      setError(FAILURE_TEXT[outcome.kind]);
    });
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate aria-describedby={alertId}>
      <Field
        label={ACCOUNT_COPY.newPassword}
        value={password}
        onChange={setPassword}
        type="password"
        autoComplete="new-password"
        inputRef={passwordRef}
      />
      <Field
        label={ACCOUNT_COPY.confirmPassword}
        value={confirm}
        onChange={setConfirm}
        type="password"
        autoComplete="new-password"
        inputRef={confirmRef}
      />
      <FormAlert id={alertId} {...(error === undefined ? {} : { message: error })} />
      <Button type="submit" size="lg" className="h-11 lg:h-9" aria-disabled={pending || undefined}>
        {ACCOUNT_COPY.submitPassword}
      </Button>
    </form>
  );
}
