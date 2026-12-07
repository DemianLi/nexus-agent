import { useEffect, useId, useRef, useState, type FormEvent } from 'react';

import { Button } from '@/components/ui/button';
import { login, type Fetch, type LoginOutcome } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { Field, FormAlert } from '@/features/account/field';

function failureText(outcome: Exclude<LoginOutcome, { kind: 'ok' }>): string {
  if (outcome.kind === 'throttled') return ACCOUNT_COPY.throttled;
  if (outcome.kind === 'offline') return ACCOUNT_COPY.offline;
  return ACCOUNT_COPY.loginFailed;
}

/**
 * 登入表單：帳號、密碼、送出。Tab 順序就是畫面順序，Enter 在任一欄位都送出。
 *
 * 失敗時焦點留在原處（送出鈕送出中只是 `aria-disabled`，不會把焦點丟掉）；漏填的欄位把焦點移到第一個空的。
 * 掛上時焦點落在帳號欄。
 *
 * 「改用重設符記登入」先不放：發符記的入口（#3752、#3754）還沒有，serve 那一側的符記登入照舊保留。
 *
 * @param onSignedIn - 登入成功；`account` 是登入用的帳號，`mustChangePassword` 是 serve 要求先換密碼。
 * @param notice - 從別處帶來、掛上時就要說的一句（改密碼時登入失效）。
 */
export function LoginForm({
  onSignedIn,
  fetch,
  notice,
}: {
  readonly onSignedIn: (account: string, mustChangePassword: boolean) => void;
  readonly fetch?: Fetch;
  readonly notice?: string;
}) {
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const idRef = useRef<HTMLInputElement>(null);
  const secretRef = useRef<HTMLInputElement>(null);
  const alertId = useId();

  useEffect(() => {
    idRef.current?.focus();
  }, []);
  // 帶來的那一句等容器掛上之後才填（`FormAlert`）。
  useEffect(() => {
    if (notice !== undefined) setError(notice);
  }, [notice]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy.current) return;
    const account = id.trim();
    if (account === '') {
      setError(ACCOUNT_COPY.missingId);
      idRef.current?.focus();
      return;
    }
    if (secret === '') {
      setError(ACCOUNT_COPY.missingPassword);
      secretRef.current?.focus();
      return;
    }
    busy.current = true;
    setPending(true);
    // 先清空：回來的若是同一句，報讀器才會再唸一次。
    setError(undefined);
    void login(account, secret, fetch).then((outcome) => {
      busy.current = false;
      setPending(false);
      if (outcome.kind === 'ok') {
        onSignedIn(account, outcome.mustChangePassword);
        return;
      }
      setError(failureText(outcome));
    });
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate aria-describedby={alertId}>
      <Field
        label={ACCOUNT_COPY.id}
        value={id}
        onChange={setId}
        autoComplete="username"
        inputRef={idRef}
      />
      <Field
        label={ACCOUNT_COPY.password}
        value={secret}
        onChange={setSecret}
        type="password"
        autoComplete="current-password"
        inputRef={secretRef}
      />
      <FormAlert id={alertId} {...(error === undefined ? {} : { message: error })} />
      <Button type="submit" size="lg" className="h-11 lg:h-9" aria-disabled={pending || undefined}>
        {ACCOUNT_COPY.submitLogin}
      </Button>
    </form>
  );
}
