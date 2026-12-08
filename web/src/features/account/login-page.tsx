import { useState } from 'react';

import type { Fetch } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { completeSignIn, wasExpired } from '@/features/account/handoff';
import { CONVERSATION_URL, replaceLocation, type Navigate } from '@/features/account/navigation';
import { SignIn } from '@/features/account/sign-in';
import { Surface } from '@/shared/blocks/surface';

const TITLE = {
  login: ACCOUNT_COPY.loginTitle,
  token: ACCOUNT_COPY.tokenTitle,
  password: ACCOUNT_COPY.passwordTitle,
} as const;

/** 標題下的說明：改密碼與符記登入各一句；一般登入只有失效導回來的才有。 */
const HINT = { token: ACCOUNT_COPY.tokenHint, password: ACCOUNT_COPY.passwordHint } as const;

/**
 * 登入頁（`login.html`）：視窗正中一張卡片，寬度到 `max-w-sm` 為止，窄螢幕留 `p-4` 的邊。走完登入（要換密碼的連改密碼）
 * 才換到對話頁；用 `replace` 換，按上一頁不會回到這張表單。
 */
export function LoginPage({
  fetch,
  navigate = replaceLocation,
}: {
  readonly fetch?: Fetch;
  readonly navigate?: Navigate;
}) {
  const [expired] = useState(wasExpired);
  return (
    <main className="flex min-h-svh items-center justify-center p-4">
      <Surface tone="raised" className="w-full max-w-sm">
        <div className="flex flex-col gap-6 p-5">
          <SignIn
            {...(fetch === undefined ? {} : { fetch })}
            onDone={(account) => {
              completeSignIn(account);
              navigate(CONVERSATION_URL);
            }}
            title={(step) => (
              <div className="flex flex-col gap-1.5">
                <h1 className="text-body font-medium">{TITLE[step]}</h1>
                {step === 'login' ? (
                  expired && (
                    <p className="text-tip text-muted-foreground">{ACCOUNT_COPY.expiredHint}</p>
                  )
                ) : (
                  <p className="text-tip text-muted-foreground">{HINT[step]}</p>
                )}
              </div>
            )}
          />
        </div>
      </Surface>
    </main>
  );
}
