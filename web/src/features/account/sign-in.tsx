import { useState, type ReactNode } from 'react';

import type { Fetch } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { LoginForm } from '@/features/account/login-form';
import { PasswordForm } from '@/features/account/password-form';

export type SignInStep = 'login' | 'password';

/**
 * 登入的兩步：登入，serve 要求換密碼（`mustChangePassword`，用重設符記登入一定是）就接著改密碼，**改好才叫 `onDone`**。
 * 改密碼時登入失效（401）就回到登入那一步、說一聲。登入頁與重新登入的對話框共用這一段，標題由呼叫端按步驟畫。
 */
export function SignIn({
  onDone,
  fetch,
  title,
}: {
  readonly onDone: () => void;
  readonly fetch?: Fetch;
  readonly title: (step: SignInStep) => ReactNode;
}) {
  const [step, setStep] = useState<{ kind: SignInStep; notice?: string }>({ kind: 'login' });
  const fetchProps = fetch === undefined ? {} : { fetch };
  return (
    <>
      {title(step.kind)}
      {step.kind === 'login' ? (
        <LoginForm
          {...fetchProps}
          {...(step.notice === undefined ? {} : { notice: step.notice })}
          onSignedIn={(mustChangePassword) => {
            if (mustChangePassword) setStep({ kind: 'password' });
            else onDone();
          }}
        />
      ) : (
        <PasswordForm
          {...fetchProps}
          onChanged={onDone}
          onSignedOut={() => setStep({ kind: 'login', notice: ACCOUNT_COPY.expired })}
        />
      )}
    </>
  );
}
