import { useRef, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type { Fetch } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { LoginForm, type LoginMethod } from '@/features/account/login-form';
import { PasswordForm } from '@/features/account/password-form';

export type SignInStep = 'login' | 'token' | 'password';

/** 兩種登入之間的切換鈕：在哪一種，就換到另一種。 */
const SWITCH: Readonly<Record<LoginMethod, { readonly to: LoginMethod; readonly label: string }>> =
  {
    password: { to: 'token', label: ACCOUNT_COPY.useToken },
    token: { to: 'password', label: ACCOUNT_COPY.usePassword },
  };

const STEP_OF: Readonly<Record<LoginMethod, SignInStep>> = { password: 'login', token: 'token' };

/**
 * 登入的兩步：用密碼或管理員發的重設符記登入，serve 要求換密碼（`mustChangePassword`；符記登入一定要）就接著改密碼，
 * **改好才叫 `onDone`**（帶登入用的帳號）。
 */
export function SignIn({
  onDone,
  fetch,
  title,
}: {
  readonly onDone: (account: string) => void;
  readonly fetch?: Fetch;
  readonly title: (step: SignInStep) => ReactNode;
}) {
  const [method, setMethod] = useState<LoginMethod>('password');
  const [changing, setChanging] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const account = useRef('');
  const fetchProps = fetch === undefined ? {} : { fetch };
  const step: SignInStep = changing ? 'password' : STEP_OF[method];
  return (
    <>
      {title(step)}
      {changing ? (
        <PasswordForm
          {...fetchProps}
          onChanged={() => onDone(account.current)}
          onSignedOut={() => {
            setNotice(ACCOUNT_COPY.expired);
            setChanging(false);
          }}
        />
      ) : (
        <>
          <LoginForm
            key={method}
            method={method}
            {...fetchProps}
            {...(notice === undefined ? {} : { notice })}
            onSignedIn={(id, mustChangePassword) => {
              account.current = id;
              if (mustChangePassword) setChanging(true);
              else onDone(id);
            }}
          />
          <Button
            type="button"
            variant="link"
            className="h-11 self-center lg:h-9"
            onClick={() => {
              setNotice(undefined);
              setMethod(SWITCH[method].to);
            }}
          >
            {SWITCH[method].label}
          </Button>
        </>
      )}
    </>
  );
}
