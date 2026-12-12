import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';

import { Button } from '@/components/ui/button';
import { login, tokenLogin, type Fetch, type LoginOutcome } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { Field, FormAlert } from '@/features/account/field';
import { useFieldError } from '@/shared/lib/use-field-error';

export type LoginMethod = 'password' | 'token';

const METHOD: Readonly<
  Record<
    LoginMethod,
    {
      readonly label: string;
      readonly autoComplete: string;
      readonly missing: string;
      readonly rejected: string;
      readonly submit: (id: string, secret: string, fetch?: Fetch) => Promise<LoginOutcome>;
    }
  >
> = {
  password: {
    label: ACCOUNT_COPY.password,
    autoComplete: 'current-password',
    missing: ACCOUNT_COPY.missingPassword,
    rejected: ACCOUNT_COPY.loginFailed,
    submit: login,
  },
  token: {
    label: ACCOUNT_COPY.token,
    autoComplete: 'one-time-code',
    missing: ACCOUNT_COPY.missingToken,
    rejected: ACCOUNT_COPY.tokenFailed,
    submit: tokenLogin,
  },
};

const FAILURE_TEXT: Readonly<Record<'throttled' | 'offline', string>> = {
  throttled: ACCOUNT_COPY.throttled,
  offline: ACCOUNT_COPY.offline,
};

type LoginField = 'id' | 'secret';

const FAILURE_FIELDS: Readonly<
  Record<'rejected' | 'throttled' | 'offline', readonly LoginField[]>
> = { rejected: ['id', 'secret'], throttled: [], offline: [] };

/**
 * 失敗時焦點留在原處（送出鈕送出中只是 `aria-disabled`，不會把焦點丟掉）；漏填的欄位把焦點移到第一個空的。
 * 掛上時焦點落在帳號欄。
 *
 * @param onSignedIn - 登入成功；`account` 是登入用的帳號，`mustChangePassword` 是 serve 要求先換密碼。
 * @param notice - 從別處帶來、掛上時就要說的一句（改密碼時登入失效）。
 */
export function LoginForm({
  method = 'password',
  onSignedIn,
  fetch,
  notice,
  accountHintId,
}: {
  readonly method?: LoginMethod;
  readonly onSignedIn: (account: string, mustChangePassword: boolean) => void;
  readonly fetch?: Fetch;
  readonly notice?: string;
  readonly accountHintId?: string | undefined;
}) {
  const how = METHOD[method];
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const idRef = useRef<HTMLInputElement>(null);
  const secretRef = useRef<HTMLInputElement>(null);
  const alertId = useId();
  const { message, fail, clear, errorIdFor, clearOnEdit } = useFieldError<LoginField>(alertId);

  useLayoutEffect(() => {
    idRef.current?.focus();
  }, []);
  // 帶來的那一句等容器掛上之後才填（`FormAlert`）。
  useEffect(() => {
    if (notice !== undefined) fail(notice);
  }, [notice]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy.current) return;
    const account = id.trim();
    if (account === '') {
      fail(ACCOUNT_COPY.missingId, ['id']);
      idRef.current?.focus();
      return;
    }
    if (secret === '') {
      fail(how.missing, ['secret']);
      secretRef.current?.focus();
      return;
    }
    busy.current = true;
    setPending(true);
    // 先清空：回來的若是同一句，報讀器才會再唸一次。
    clear();
    void how.submit(account, secret, fetch).then((outcome) => {
      busy.current = false;
      setPending(false);
      if (outcome.kind === 'ok') {
        onSignedIn(account, outcome.mustChangePassword);
        return;
      }
      fail(
        outcome.kind === 'rejected' ? how.rejected : FAILURE_TEXT[outcome.kind],
        FAILURE_FIELDS[outcome.kind],
      );
    });
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={submit} noValidate aria-describedby={alertId}>
      <Field
        label={ACCOUNT_COPY.id}
        value={id}
        onChange={clearOnEdit('id', setId)}
        autoComplete="username"
        errorId={errorIdFor('id')}
        hintId={accountHintId}
        inputRef={idRef}
      />
      <Field
        label={how.label}
        value={secret}
        onChange={clearOnEdit('secret', setSecret)}
        errorId={errorIdFor('secret')}
        type="password"
        autoComplete={how.autoComplete}
        inputRef={secretRef}
      />
      <FormAlert id={alertId} {...(message === undefined ? {} : { message })} />
      <Button type="submit" size="lg" className="h-11 lg:h-9" aria-disabled={pending || undefined}>
        {ACCOUNT_COPY.submitLogin}
      </Button>
    </form>
  );
}
