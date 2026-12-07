import { useState } from 'react';

import type { Fetch } from '@/features/account/api';
import { ACCOUNT_COPY } from '@/features/account/copy';
import { completeSignIn, wasExpired } from '@/features/account/handoff';
import { CONVERSATION_URL, replaceLocation, type Navigate } from '@/features/account/navigation';
import { SignIn } from '@/features/account/sign-in';
import { Surface } from '@/shared/blocks/surface';

const TITLE = { login: ACCOUNT_COPY.loginTitle, password: ACCOUNT_COPY.passwordTitle } as const;

/**
 * 登入頁（`login.html`）：視窗正中一張卡片，寬度到 `max-w-sm` 為止，窄螢幕留 `p-4` 的邊。走完登入（要換密碼的連改密碼）
 * 才換到對話頁；用 `replace` 換，按上一頁不會回到這張表單。
 *
 * 對話中途登入失效被導回來的（`handoff.ts` 有失效的暫存），標題下多一句說明，跟一般進來的登入頁分得出來。登入走完先交接
 * （`completeSignIn`：同一個帳號帶草稿、換帳號丟掉）再換頁。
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
                {step === 'password' && (
                  <p className="text-tip text-muted-foreground">{ACCOUNT_COPY.passwordHint}</p>
                )}
                {step === 'login' && expired && (
                  <p className="text-tip text-muted-foreground">{ACCOUNT_COPY.expiredHint}</p>
                )}
              </div>
            )}
          />
        </div>
      </Surface>
    </main>
  );
}
