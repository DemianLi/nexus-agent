import { useEffect, useId, useRef, useState, type FormEvent } from 'react';

import { Button } from '@/components/ui/button';
import { login, tokenLogin, type Fetch, type LoginOutcome } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { Field, FormAlert } from '@/features/account/field';

type Mode = 'password' | 'token';

function failureText(outcome: Exclude<LoginOutcome, { kind: 'ok' }>, mode: Mode): string {
  if (outcome.kind === 'throttled') return ACCOUNT_COPY.throttled;
  if (outcome.kind === 'offline') return ACCOUNT_COPY.offline;
  return mode === 'token' ? ACCOUNT_COPY.tokenLoginFailed : ACCOUNT_COPY.loginFailed;
}

/**
 * 登入表單：帳號、密碼（或重設符記）、送出，最後是切換密碼與重設符記的鈕。Tab 順序就是畫面順序，Enter 在任一欄位都送出。
 *
 * 失敗時焦點留在原處（送出鈕送出中只是 `aria-disabled`，不會把焦點丟掉）；漏填的欄位把焦點移到第一個空的。
 * 掛上時焦點落在帳號欄。
 *
 * @param onSignedIn - 登入成功；`mustChangePassword` 是 serve 要求先換密碼（用重設符記登入一定是）。
 * @param notice - 從別處帶來、掛上時就要說的一句（改密碼時登入失效）。
 */
export function LoginForm({
  onSignedIn,
  fetch,
  notice,
}: {
  readonly onSignedIn: (mustChangePassword: boolean) => void;
  readonly fetch?: Fetch;
  readonly notice?: string;
}) {
  const [mode, setMode] = useState<Mode>('password');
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
      setError(mode === 'token' ? ACCOUNT_COPY.missingToken : ACCOUNT_COPY.missingPassword);
      secretRef.current?.focus();
      return;
    }
    busy.current = true;
    setPending(true);
    // 先清空：回來的若是同一句，報讀器才會再唸一次。
    setError(undefined);
    const attempt = mode === 'token' ? tokenLogin : login;
    void attempt(account, secret, fetch).then((outcome) => {
      busy.current = false;
      setPending(false);
      if (outcome.kind === 'ok') {
        onSignedIn(outcome.mustChangePassword);
        return;
      }
      setError(failureText(outcome, mode));
    });
  };

  const switchMode = () => {
    setMode(mode === 'password' ? 'token' : 'password');
    setSecret('');
    setError(undefined);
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
        key={mode}
        label={mode === 'token' ? ACCOUNT_COPY.token : ACCOUNT_COPY.password}
        value={secret}
        onChange={setSecret}
        type="password"
        autoComplete={mode === 'token' ? 'one-time-code' : 'current-password'}
        inputRef={secretRef}
      />
      <FormAlert id={alertId} {...(error === undefined ? {} : { message: error })} />
      <Button type="submit" size="lg" className="h-11 lg:h-9" aria-disabled={pending || undefined}>
        {ACCOUNT_COPY.submitLogin}
      </Button>
      <Button type="button" variant="link" className="h-11 lg:h-9" onClick={switchMode}>
        {mode === 'password' ? ACCOUNT_COPY.useToken : ACCOUNT_COPY.usePassword}
      </Button>
    </form>
  );
}
